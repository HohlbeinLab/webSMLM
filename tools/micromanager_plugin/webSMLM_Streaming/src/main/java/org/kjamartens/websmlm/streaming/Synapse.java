package org.kjamartens.websmlm.streaming;

import java.util.Arrays;
import java.util.Base64;
import java.util.Locale;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.Predicate;

/** One finite, operator-approved transaction. No arbitrary property writes or scripts. */
final class Synapse {
    interface Device {
        String inventory() throws Exception;
        String properties(String name) throws Exception;
        String preset(String name, boolean apply) throws Exception;
        String cameraSetting(String command, boolean apply) throws Exception;
        String zoom(double ratio) throws Exception;
        String identity() throws Exception;
        String focus() throws Exception;
        double z() throws Exception;
        default boolean hasZRange() throws Exception {return false;}
        default String motionInfo(){return "Limits not reported";}
        default double trialExposure(double ms) throws Exception {return ms;}
        void moveZ(double target) throws Exception;
        double exposure() throws Exception;
        void expose(double ms) throws Exception;
        void checkRange(boolean z, double low, double high) throws Exception;
        Frame snap() throws Exception;
    }

    static final class Frame {
        final int w, h, depth;
        final double score, high, clipped;
        final byte[] thumbnail;
        final int width, height;

        Frame(int w, int h, int depth, Object pixels) {
            require(w >= 16 && h >= 16 && depth >= 8 && depth <= 16 &&
                ((pixels instanceof byte[] && depth == 8 && ((byte[])pixels).length == (long)w*h) ||
                 (pixels instanceof short[] && ((short[])pixels).length == (long)w*h)),
                "Use a single grayscale camera with known 8–16 bit depth.");
            this.w=w; this.h=h; this.depth=depth;
            int ceiling=(1<<depth)-1;
            int[] hist=new int[ceiling+1];
            int x0=Math.max(0,(w-256)/2), y0=Math.max(0,(h-256)/2);
            int x1=Math.min(w,x0+256), y1=Math.min(h,y0+256), n=0;
            double sum=0, sum2=0, gradient=0, correlation=0;
            // Central crop. Normalize gradient energy by contrast and reject noise-dominated fields.
            for(int y=y0+2;y<y1;y++) for(int x=x0+2;x<x1;x++) {
                int i=y*w+x, v=pixel(pixels,i);
                require(v<=ceiling,"Camera values exceed the reported bit depth.");
                hist[v]++; n++; sum+=v; sum2+=(double)v*v;
                double dx=v-pixel(pixels,i-2), dy=v-pixel(pixels,i-2*w);
                gradient+=dx*dx+dy*dy;
                dx=v-pixel(pixels,i-1); dy=v-pixel(pixels,i-w);
                correlation+=dx*dx+dy*dy;
            }
            double variance=Math.max(0,sum2-sum*sum/n);
            int p=0, count=0;
            while(p<ceiling && count+hist[p]<n*.999)count+=hist[p++];
            high=(double)p/ceiling; clipped=(double)hist[ceiling]/n;
            score=variance>n && correlation<3.2*variance && clipped<.01 ? gradient/(4*variance) : 0;
            double scale=Math.min(1,240.0/Math.max(w,h));
            width=Math.max(1,(int)Math.round(w*scale)); height=Math.max(1,(int)Math.round(h*scale));
            thumbnail=new byte[width*height];
            for(int y=0;y<height;y++) for(int x=0;x<width;x++) {
                int v=pixel(pixels,((int)((long)y*h/height))*w+(int)((long)x*w/width));
                thumbnail[y*width+x]=(byte)Math.min(255,Math.round(v*255.0/ceiling));
            }
        }
        private static int pixel(Object p,int i) {
            return p instanceof byte[] ? ((byte[])p)[i]&255 : ((short[])p)[i]&65535;
        }
    }

    static void require(boolean value,String reason) {
        if(!value)throw new IllegalArgumentException(reason);
    }
    static String num(double x){return Math.abs(x)<.00005?"0":String.format(Locale.ROOT,"%.4f",x).replaceFirst("\\.?0+$","");}
    private final Device d;
    private final BooleanSupplier active;
    private final Predicate<String> approve;
    private final Consumer<String> progress;
    private String identity;
    private double exposure, position;
    private boolean moving, changed;
    private Frame first;

    Synapse(Device device,BooleanSupplier active,Predicate<String> approve,Consumer<String> progress) {
        d=device; this.active=active; this.approve=approve; this.progress=progress;
    }
    private void valid() { require(active.getAsBoolean(),"Request stopped or expired."); }
    private void confirm(String plan) {
        valid();
        require(approve.test(plan),"Request declined.");
        valid();
    }
    private void guard() throws Exception {
        valid();
        require(identity.equals(d.identity()),"Device, acquisition or field changed.");
        if(moving)require(Math.abs(position-d.z())<.0005,"Z changed outside this request.");
        if(Double.isFinite(exposure))require(Math.abs(d.exposure()-exposure)<.0005,"Exposure changed.");
        valid();
    }
    private void move(double target) throws Exception {
        guard();
        if(Math.abs(position-target)<.0005)return;
        require(Math.abs(position-target)<=1 || d.hasZRange(),"Z range unavailable.");
        d.checkRange(true,target,target);
        valid(); changed=true; d.moveZ(target);
        position=d.z();
        require(Math.abs(position-target)<.0005,"Z readback did not match the target.");
        guard();
    }
    private void setExposure(double target) throws Exception {
        guard(); d.checkRange(false,target,target); valid();
        changed=true; d.expose(target);
        exposure=d.exposure();
        require(Math.abs(exposure-target)<=Math.max(.001,target*.01),"Exposure readback did not match.");
        guard();
    }
    private Frame capture() throws Exception {
        guard();
        Frame f=d.snap();
        guard();
        if(first==null)first=f;
        require(f.w==first.w && f.h==first.h && f.depth==first.depth,"Camera geometry changed.");
        progress.accept(f.width+" "+f.height+" "+(moving?num(position):"-")+" "+num(exposure)+" "+
            num(f.score)+" "+num(f.high)+" "+Base64.getEncoder().encodeToString(f.thumbnail));
        return f;
    }
    private String focus(double step,boolean combined) throws Exception {
        double base=position, lo=base-2*step, hi=base+2*step;
        d.checkRange(true,lo,hi);
        if(!combined)confirm(d.motionInfo()+"\nCompare five Z planes on "+d.focus()+" from "+num(lo)+" to "+num(hi)+" µm.\n"+
            "Current Z "+num(base)+" µm. Six fresh snaps at "+num(exposure)+" ms each.\n"+
            "Verify clearance over this full range and the illumination settings.\n"+
            "A stop or fault can leave the drive at the last measured plane.");
        Frame[] samples=new Frame[5];
        int best=2;
        for(int i:new int[]{2,1,0,3,4}) {
            move(base+(i-2)*step);
            samples[i]=capture();
            if(samples[i].score>samples[best].score)best=i;
        }
        boolean usable=Arrays.stream(samples).allMatch(f->f.score>0);
        boolean peak=usable && best>0 && best<4 && best!=2 &&
            samples[best].score>samples[2].score*1.05 &&
            samples[best].score>samples[best-1].score*1.02 && samples[best].score>samples[best+1].score*1.02;
        move(peak?base+(best-2)*step:base);
        Frame verification=capture();
        boolean improved=peak && verification.score>samples[2].score*1.05 &&
            verification.score>=samples[best].score*.9;
        if(!improved)move(base);
        String reason=!usable?"Insufficient structure or clipping.":best==0||best==4?"Peak at scan edge.":"No repeatable improvement.";
        return (improved?"Improved sampled sharpness.":reason+" Original Z restored.")+
            " Z "+num(position)+" µm · initial "+num(samples[2].score)+" · verification "+num(verification.score)+".";
    }

    private String tuneExposure(boolean combined) throws Exception {
        double base=exposure;
        require(base<=1000,"Use a starting exposure of at most 1000 ms.");
        if(!combined)confirm("Test exposure with up to two fresh snaps. Current "+num(base)+" ms.\n"+
            "One trial between "+num(base/2)+" and "+num(Math.min(1000,base*2))+" ms.\n"+
            "Target 70% of full scale at the central crop’s 99.9th percentile.\n"+
            "Check shutter, illumination and sample tolerance.");
        Frame initial=capture();
        if(initial.high<=.01 || Math.abs(initial.high-.70)<.05)
            return "Exposure unchanged. "+quality(initial);
        double target=Math.min(1000,base*Math.max(.5,Math.min(2,initial.high>=.999?.5:.7/initial.high)));
        target=d.trialExposure(target);
        require(target>=base/2 && target<=Math.min(1000,base*2),"Camera limits prevent this trial.");
        if(Math.abs(target-base)<.001)return "Exposure unchanged. "+quality(initial);
        setExposure(target);
        Frame trial=capture();
        if(Math.abs(trial.high-.70)>=Math.abs(initial.high-.70) || trial.clipped>.001){
            setExposure(base);
            return "No verified improvement. Restored "+num(exposure)+" ms.";
        }
        return "Exposure "+num(base)+" → "+num(exposure)+" ms. "+quality(trial);
    }
    private String quality(Frame f){
        return f.w+" × "+f.h+" · central P99.9 "+num(f.high*100)+"% of range · "+num(f.clipped*100)+
            "% clipped · "+(f.score>0?"relative sharpness "+num(f.score):"sharpness inconclusive")+".";
    }

    String run(String op,String arg){
        try {
            valid();
            if(op.equals("info")||op.equals("inspect")){
                confirm("Share "+(op.equals("info")?"device names, status, calibration and preset names":"property descriptions for "+arg)+
                    "\nwith the requesting local webSMLM tab?");
                return "ok "+(op.equals("info")?d.inventory():d.properties(arg));
            }
            if(op.equals("preset")||op.equals("camera")){
                boolean preset=op.equals("preset");
                String change=preset?d.preset(arg,false):d.cameraSetting(arg,false);
                require(change.length()<=1100,"Review the full configuration in Micro-Manager.");
                confirm("Apply this "+(preset?"Micro-Manager preset":"camera setting")+"?\n"+change+
                    "\nCheck mechanical clearance and optical settings.");
                valid();
                require(change.equals(preset?d.preset(arg,false):d.cameraSetting(arg,false)),"Preset or current settings changed.");
                valid(); changed=true;
                return "ok "+(preset?d.preset(arg,true):d.cameraSetting(arg,true));
            }
            if(op.equals("zoom")&&(arg.equals("in")||arg.equals("out"))){
                confirm("Zoom "+arg+" on the Snap/Live display? Optical magnification stays unchanged.");
                return "ok "+d.zoom(arg.equals("in")?-1.25:-.8);
            }
            require(arg.matches("[+-]?[0-9]{1,4}(?:\\.[0-9]{1,3})?"),"Invalid numeric argument.");
            double v=Double.parseDouble(arg);
            if(op.equals("zoom")){
                require(v>=.1 && v<=8,"Specify display zoom between 0.1× and 8×.");
                confirm("Set the Snap/Live display to "+num(v)+"×? Optical magnification stays unchanged.");
                return "ok "+d.zoom(v);
            }
            moving=op.equals("z")||op.equals("focus")||op.equals("optimize");
            identity=d.identity();
            if(moving){
                require(!d.focus().isEmpty(),"No Z focus drive is assigned.");
                position=d.z();
                require(Double.isFinite(position),"Z position unavailable.");
            }
            exposure=op.equals("z")?Double.NaN:d.exposure();
            if(!op.equals("z"))require(Double.isFinite(exposure)&&exposure>0,"Camera exposure unavailable.");
            if(op.equals("z")){
                require(Math.abs(v)>=.001,"Use a signed Z step in µm.");
                require(Math.abs(v)<=1 || d.hasZRange(),"No verified Z range. Use a step up to 1 µm or move directly in Micro-Manager.");
                double target=position+v;
                d.checkRange(true,target,target);
                confirm(d.motionInfo()+"\nMove "+d.focus()+" from "+num(position)+" to "+num(target)+" µm?\n"+
                    "Positive Z means increasing drive coordinates. Verify objective clearance.");
                move(target);
                return "ok Z readback "+num(position)+" µm.";
            }
            if(op.equals("focus")){
                require(v>=.001 && v<=.25,"Use a focus step of 0.001 to 0.25 µm.");
                return "ok "+focus(v,false);
            }
            if(op.equals("exposure")){
                require(v>=.001 && v<=1000,"Specify exposure from 0.001 to 1000 ms.");
                d.checkRange(false,v,v);
                confirm("Set camera exposure from "+num(exposure)+" to "+num(v)+" ms?");
                setExposure(v);
                return "ok Exposure readback "+num(exposure)+" ms.";
            }
            if(op.equals("tune"))return "ok "+tuneExposure(false);
            if(op.equals("optimize")){
                require(v>=.001 && v<=.25 && exposure<=1000,"Check the focus increment and initial exposure.");
                double lo=position-2*v, hi=position+2*v;
                d.checkRange(true,lo,hi);
                confirm(d.motionInfo()+"\nCheck exposure and focus on "+d.focus()+"?\n"+
                    "Z "+num(position)+" µm. Test range "+num(lo)+" to "+num(hi)+" µm.\n"+
                    "Up to eight snaps between "+num(exposure/2)+" and "+num(Math.min(1000,exposure*2))+" ms each.\n"+
                    "Check objective clearance, shutter and illumination. A stop can leave the last settings active.");
                String report=tuneExposure(true);
                if(first.high<=.01)return "ok "+report+" Too little signal for a focus search.";
                return "ok "+report+"\n"+focus(v,true);
            }
            require(op.equals("snap"),"Unsupported operation.");
            confirm("Capture one fresh frame at "+num(exposure)+" ms?\n"+
                "Check shutter and illumination. A downsampled preview goes to the requesting local tab.");
            return "ok "+quality(capture());
        } catch(Exception ex){
            return "error "+(ex instanceof IllegalArgumentException?ex.getMessage():"Micro-Manager could not complete the request.")+
                (changed?" Check the instrument and current settings. No further commands sent.":"");
        }
    }
}
