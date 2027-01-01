package org.kjamartens.websmlm.streaming;

// Pure decision logic, including the complete scan against synthetic point spread functions.
public final class SynapseTest {
    private static class Fake implements Synapse.Device {
        double z=10, best=10.1, exposure=10;
        int moved, snaps, exposures, images, approvals;
        boolean decline, cancel, busy, flat, verificationFails, changeDuringReview;
        public String inventory(){return "Camera C";}
        public String properties(String name){return "Gain";}
        public String preset(String name,boolean apply){return "Filter";}
        public String cameraSetting(String command,boolean apply){return "Gain";}
        public String zoom(double ratio){return "Display "+ratio;}
        public String identity(){Synapse.require(!busy,"Busy");return "Camera C";}
        public String focus(){return "Z";}
        public double z(){return z;}
        public void moveZ(double target){moved++;z=target;}
        public double exposure(){return exposure;}
        public void expose(double ms){exposures++;exposure=ms;}
        public void checkRange(boolean axis,double lo,double hi){
            if(axis)Synapse.require(lo>=9.5&&hi<=10.5,"Range");
        }
        public Synapse.Frame snap(){
            snaps++;
            byte[] data=new byte[128*128];
            double width=1+Math.abs(z-best)*6;
            for(int i=0;i<data.length;i++){
                double x=i%32-16, y=(i/128)%32-16;
                data[i]=(byte)(flat||(verificationFails&&snaps==6)?10:
                    Math.min(255,10+Math.round(9*exposure*Math.exp(-(x*x+y*y)/(2*width*width)))));
            }
            return new Synapse.Frame(128,128,8,data);
        }
        String run(String op,String arg){
            return new Synapse(this,()->!cancel||snaps<2,t->{
                approvals++;
                if(changeDuringReview)z+=.01;
                return !decline;
            },s->images++).run(op,arg);
        }
    }
    private static void check(boolean value,String why){
        if(!value)throw new AssertionError(why);
    }
    public static void main(String[] args){
        Fake f=new Fake();
        String report=f.run("focus","0.1");
        check(report.contains("Improved")&&f.z==10.1&&f.images==6&&f.approvals==1,report);
        for(String kind:new String[]{"flat","edge","verification"}){
            f=new Fake(); f.flat=kind.equals("flat"); f.verificationFails=kind.equals("verification");
            if(kind.equals("edge"))f.best=10.4;
            report=f.run("focus","0.1");
            check(report.contains("restored")&&f.z==10&&f.snaps==6,report);
        }
        f=new Fake();f.cancel=true;
        check(f.run("focus","0.1").startsWith("error")&&f.snaps==2&&f.moved==1,"no motion after cancellation");
        f=new Fake();f.changeDuringReview=true;
        check(f.run("z","-0.1").startsWith("error")&&f.moved==0,"changed position");
        f=new Fake();f.decline=true;
        check(f.run("focus","0.1").startsWith("error")&&f.snaps==0&&f.moved==0,"declined");
        f=new Fake();f.busy=true;
        check(f.run("z","0.1").startsWith("error")&&f.moved==0,"busy");
        f=new Fake();
        for(String value:new String[]{"0","0.6","1e-1","1.0001","NaN","-9","0.2 xyz"}){
            check(f.run("z",value).startsWith("error")&&f.moved==0,"invalid or outside driver limits "+value);
        }
        check(f.run("z","-0.1").startsWith("ok")&&f.z==9.9,"signed Z");
        check(f.run("exposure","12").startsWith("ok")&&f.exposure==12,"exposure");
        f=new Fake(){
            @Override public boolean hasZRange(){return true;}
            @Override public void checkRange(boolean axis,double lo,double hi){Synapse.require(lo>=0&&hi<=20,"Range");}
        };
        check(f.run("z","2.5").startsWith("ok")&&f.z==12.5&&f.approvals==1,"verified range");
        check(f.run("z","8").startsWith("error")&&f.z==12.5&&f.moved==1,"reported Z range enforced");
        f=new Fake();report=f.run("tune","0");
        check(f.snaps==2&&f.exposure>10&&f.exposure<=20&&f.approvals==1,report);
        f=new Fake(){@Override public void expose(double ms){super.expose(ms);flat=true;}};
        report=f.run("tune","0");
        check(f.exposures==2&&f.exposure==10,report);
        f=new Fake();report=f.run("optimize","0.1");
        check(f.snaps==8&&f.approvals==1&&f.images==8&&f.z==10.1&&f.exposure>10,report);
        System.out.println("Synapse focus, exposure, rejection, cancellation and readback tests passed.");
    }
}
