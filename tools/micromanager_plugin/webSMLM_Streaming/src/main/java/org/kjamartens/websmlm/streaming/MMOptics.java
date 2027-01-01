package org.kjamartens.websmlm.streaming;

import mmcorej.CMMCore;
import mmcorej.Configuration;
import mmcorej.DeviceType;
import mmcorej.MMCoreJ;
import mmcorej.PropertySetting;
import mmcorej.StrVector;
import org.micromanager.Studio;
import org.micromanager.data.Image;
import org.micromanager.display.DisplayWindow;

import javax.swing.SwingUtilities;
import java.util.List;
import java.util.concurrent.FutureTask;

import static org.kjamartens.websmlm.streaming.Synapse.num;
import static org.kjamartens.websmlm.streaming.Synapse.require;

/** Always discover the current MMCore roles. Never load a configuration or guess a device label. */
final class MMOptics implements Synapse.Device {
    private final Studio studio;
    private final CMMCore core;

    private final String cameraId, focusId;
    MMOptics(Studio studio) {
        this.studio=studio;
        core=studio.core();
        cameraId=core.getCameraDevice();
        focusId=core.getFocusDevice();
    }

    private interface Read { String get() throws Exception; }
    private static String read(Read r) {
        try {
            String s=r.get();
            return s==null||s.isEmpty()?"unassigned":s;
        } catch(Exception e) {return "unavailable";}
    }
    private static String list(StrVector values) {
        StringBuilder text=new StringBuilder();
        for(int i=0;i<values.size();i++){
            if(text.length()>1500){text.append(" …");break;}
            if(i!=0)text.append(", ");
            text.append(values.get(i));
        }
        return text.toString();
    }
    private String range(String id,String property) throws Exception {
        if(!core.hasProperty(id,property)||!core.hasPropertyLimits(id,property))return "limits not reported";
        return num(core.getPropertyLowerLimit(id,property))+" … "+num(core.getPropertyUpperLimit(id,property));
    }
    public String inventory() throws Exception {
        String camera=core.getCameraDevice(), stage=core.getXYStageDevice(), z=focus();
        StringBuilder out=new StringBuilder();
        out.append("Camera · ").append(read(()->camera));
        if(!camera.isEmpty())out.append(" · ").append(read(()->num(exposure())+" ms · "+core.getImageBitDepth()+" bit · "+core.getImageWidth()+" × "+core.getImageHeight()));
        out.append(" · Live ").append(studio.live().isLiveModeOn()?"on":"off");
        out.append(studio.acquisitions().isAcquisitionRunning()?" · acquiring":"");
        out.append("\nXY stage · ").append(read(()->stage));
        if(!stage.isEmpty())out.append(" · ").append(read(()->num(core.getXPosition(stage))+", "+num(core.getYPosition(stage))+" µm"));
        out.append("\nZ drive · ").append(read(()->z));
        if(!z.isEmpty())out.append(" · ").append(read(()->num(core.getPosition(z))+" µm"))
            .append(" · ").append(read(()->range(z,MMCoreJ.getG_Keyword_Position())))
            .append(" · ").append(read(()->{
                int dir=core.getFocusDirection(z);
                return dir==0?"direction unknown":dir>0?"+Z toward sample":"+Z away from sample";
            }));
        if(!camera.isEmpty())out.append("\nExposure range (ms) · ").append(read(()->range(camera,"Exposure")));
        double px=core.getPixelSizeUm();
        out.append("\n").append(px>0?num(px*1000)+" nm/px":"Pixel size uncalibrated");
        out.append("\n\nMagnifier factor · ").append(read(()->num(core.getMagnificationFactor())+"×"));
        out.append("\nAutofocus device · ").append(read(core::getAutoFocusDevice));
        if(!core.getAutoFocusDevice().isEmpty())out.append(" · ").append(read(()->core.isContinuousFocusEnabled()?
            (core.isContinuousFocusLocked()?"locked":"seeking"):"continuous focus off"));
        out.append("\nAutofocus method · ").append(read(()->studio.getAutofocusManager().getAutofocusMethod().getName()));
        out.append("\nShutter · ").append(read(core::getShutterDevice)).append(core.getAutoShutter()?" · automatic":" · manual");
        out.append("\nLoaded devices\n");
        StrVector ids=core.getLoadedDevices();
        for(int i=0;i<ids.size();i++){
            String id=ids.get(i);
            out.append(id).append(" · ").append(read(()->core.getDeviceType(id).toString())).append('\n');
        }
        out.append("\nPreset groups · current → available\n");
        StrVector groups=core.getAvailableConfigGroups();
        for(int i=0;i<groups.size();i++){
            String g=groups.get(i);
            out.append(g).append(" · ").append(read(()->core.getCurrentConfig(g))).append(" → ")
                .append(list(core.getAvailableConfigs(g))).append('\n');
        }
        return out.toString();
    }

    private static String match(StrVector choices,String name) {
        String found=null;
        for(int i=0;i<choices.size();i++){
            String choice=choices.get(i);
            if(!choice.equalsIgnoreCase(name))continue;
            require(found==null,"Ambiguous device or preset name.");
            found=choice;
        }
        require(found!=null,"Name unavailable. Ask for microscope status to see the loaded devices and presets.");
        return found;
    }
    public String properties(String name) throws Exception {
        String label="@camera".equals(name)?cameraId:"@z".equals(name)?focusId:"@xy".equals(name)?core.getXYStageDevice():name;
        require(!label.isEmpty(),"No device is assigned to this role.");
        String id=match(core.getLoadedDevices(),label);
        StrVector names=core.getDevicePropertyNames(id);
        StringBuilder out=new StringBuilder(id+" · "+names.size()+" properties\n\n");
        for(int i=0;i<names.size();i++){
            String p=names.get(i);
            out.append(p).append(" · ").append(read(()->{
                String access=core.isPropertyReadOnly(id,p)?"read only":"configurable in MM";
                DeviceType type=core.getDeviceType(id);
                if(type==DeviceType.CameraDevice&&cameraSetting(p) || type==DeviceType.StateDevice&&("Label".equals(p)||"State".equals(p)) ||
                    type==DeviceType.StageDevice&&p.equals(MMCoreJ.getG_Keyword_Position()))
                    access+=" · "+read(()->core.getProperty(id,p));
                if(core.hasPropertyLimits(id,p))return access+" · "+range(id,p);
                String choices=list(core.getAllowedPropertyValues(id,p));
                return choices.isEmpty()?access:access+" · "+choices;
            })).append('\n');
        }
        return out.toString();
    }
    private void idle() {
        require(!studio.acquisitions().isAcquisitionRunning()&&!studio.live().isLiveModeOn()&&!core.isSequenceRunning(),
            "End the acquisition and turn camera Live off first.");
    }
    public String identity() throws Exception {
        idle();
        String xy=core.getXYStageDevice(), z=focus(), camera=core.getCameraDevice(), channel=core.getChannelGroup();
        require(cameraId.equals(camera)&&focusId.equals(z),"Assigned camera or focus drive changed.");
        require(camera.isEmpty()||!core.deviceBusy(camera),"Camera busy.");
        require(xy.isEmpty()||!core.deviceBusy(xy),"XY stage busy.");
        return camera+"\n"+z+"\n"+xy+"\n"+(xy.isEmpty()?"":core.getXPosition(xy)+" "+core.getYPosition(xy))+
            "\n"+channel+"\n"+(channel.isEmpty()?"":core.getCurrentConfig(channel))+"\n"+core.getPixelSizeUm()+
            "\n"+core.getShutterDevice()+" "+core.getAutoShutter()+" "+core.getAutoFocusDevice()+
            "\n"+core.getImageWidth()+" "+core.getImageHeight()+" "+core.getImageBitDepth();
    }
    public String focus(){return core.getFocusDevice();}
    public double z() throws Exception {
        String id=focus();
        require(!id.isEmpty()&&!core.deviceBusy(id),"No idle Z drive.");
        require(core.getAutoFocusDevice().isEmpty()||!core.isContinuousFocusEnabled(),"Continuous autofocus is active. Leave it in control or release it in Micro-Manager.");
        require(!core.isContinuousFocusDrive(id),"This drive is assigned to continuous focus.");
        return core.getPosition(id);
    }
    // Larger direct moves require a finite, non-degenerate range and agreement with the drive's readback.
    public boolean hasZRange() throws Exception {
        String p=MMCoreJ.getG_Keyword_Position();
        if(!core.hasProperty(focusId,p)||!core.hasPropertyLimits(focusId,p))return false;
        double low=core.getPropertyLowerLimit(focusId,p), high=core.getPropertyUpperLimit(focusId,p), current=z();
        return Double.isFinite(low+high)&&low<high&&current>=low&&current<=high&&
            Math.abs(Double.parseDouble(core.getProperty(focusId,p))-current)<.0005;
    }
    public String motionInfo(){
        return read(()->"Z drive limits · "+range(focusId,MMCoreJ.getG_Keyword_Position()))+
            "\n"+read(()->{
                int dir=core.getFocusDirection(focusId);
                return dir==0?"Z direction unknown":dir>0?"+Z toward sample":"+Z away from sample";
            });
    }
    public double trialExposure(double requested) throws Exception {
        if(core.hasProperty(cameraId,"Exposure")&&core.hasPropertyLimits(cameraId,"Exposure")){
            requested=Math.max(core.getPropertyLowerLimit(cameraId,"Exposure"),
                Math.min(core.getPropertyUpperLimit(cameraId,"Exposure"),requested));
        }
        return requested;
    }
    public void checkRange(boolean z,double low,double high) throws Exception {
        String id=z?focus():core.getCameraDevice(), p=z?MMCoreJ.getG_Keyword_Position():"Exposure";
        require(!id.isEmpty()&&Double.isFinite(low+high),"Missing device or invalid target.");
        if(core.hasProperty(id,p)&&core.hasPropertyLimits(id,p)){
            require(low>=core.getPropertyLowerLimit(id,p)&&high<=core.getPropertyUpperLimit(id,p),
                "Target outside the reported "+p+" limits on "+id+".");
        }
    }
    public void moveZ(double target) throws Exception {
        require(focusId.equals(focus()),"Z drive changed.");
        core.setPosition(focusId,target);
        core.waitForDevice(focusId);
    }
    public double exposure() throws Exception {
        String id=core.getCameraDevice();
        require(!id.isEmpty(),"No camera assigned.");
        return core.getExposure(id);
    }
    public void expose(double ms) throws Exception {
        require(cameraId.equals(core.getCameraDevice()),"Camera changed.");
        core.setExposure(cameraId,ms);
        core.waitForDevice(cameraId);
        SwingUtilities.invokeLater(()->studio.app().refreshGUIFromCache());
    }
    public Synapse.Frame snap() throws Exception {
        idle();
        require(cameraId.equals(core.getCameraDevice()),"Camera changed.");
        require(core.getNumberOfCameraChannels()==1,"Select one grayscale camera channel first.");
        int depth=(int)core.getImageBitDepth();
        List<Image> images=studio.live().snap(false);
        require(images!=null && images.size()==1,"Expected one fresh camera frame.");
        Image image=images.get(0);
        require(image.getNumComponents()==1,"Select a monochrome camera.");
        return new Synapse.Frame(image.getWidth(),image.getHeight(),depth,image.getRawPixels());
    }

    public String zoom(double ratio) throws Exception {
        FutureTask<String> result=new FutureTask<>(()->{
            DisplayWindow display=studio.live().getDisplay();
            require(display!=null,"Open the Snap/Live display in Micro-Manager first.");
            double target=ratio<0?display.getZoom()*-ratio:ratio;
            require(target>=.1&&target<=8,"Display zoom outside the allowed range.");
            display.setZoom(target);
            return "Snap/Live display "+num(display.getZoom())+"×. Optical magnification unchanged.";
        });
        SwingUtilities.invokeAndWait(result);
        try{return result.get();}
        catch(java.util.concurrent.ExecutionException e){
            if(e.getCause() instanceof IllegalArgumentException)throw (IllegalArgumentException)e.getCause();
            throw e;
        }
    }

    // Only named camera controls with a driver-supplied domain. Never accept arbitrary device writes.
    private static boolean cameraSetting(String p) {
        return p.matches("(?i)Binning|Gain|Pixel[ _-]?Type|Readout[ _-]?Mode|Readout[ _-]?Rate|Readout[ _-]?Speed|Pixel[ _-]?Clock");
    }
    public String cameraSetting(String command,boolean apply) throws Exception {
        idle();
        String[] parts=command.split("=",-1);
        require(parts.length==2 && !cameraId.isEmpty() && cameraId.equals(core.getCameraDevice()),"Select a camera and a supported setting.");
        String p=match(core.getDevicePropertyNames(cameraId),parts[0].trim());
        require(cameraSetting(p)&&!core.isPropertyReadOnly(cameraId,p)&&!core.deviceBusy(cameraId),"Camera setting unavailable or busy.");
        String value=parts[1].trim();
        StrVector choices=core.getAllowedPropertyValues(cameraId,p);
        boolean numeric=choices.size()==0;
        if(!numeric)value=match(choices,value);
        else {
            require(core.hasPropertyLimits(cameraId,p)&&value.matches("-?[0-9]{1,9}(?:\\.[0-9]{1,6})?"),"No supported range for this setting.");
            double n=Double.parseDouble(value);
            require(n>=core.getPropertyLowerLimit(cameraId,p)&&n<=core.getPropertyUpperLimit(cameraId,p),
                "Value outside the reported limits.");
        }
        String before=core.getProperty(cameraId,p);
        String plan=cameraId+" · "+p+" · "+before+" → "+value;
        if(!apply)return plan;
        require(cameraId.equals(core.getCameraDevice()),"Camera changed.");
        core.setProperty(cameraId,p,value);
        core.waitForDevice(cameraId);
        String actual=core.getProperty(cameraId,p);
        SwingUtilities.invokeLater(()->studio.app().refreshGUI());
        require(numeric?Double.parseDouble(actual)==Double.parseDouble(value):actual.equals(value),"Camera readback did not match.");
        return cameraId+" · "+p+" = "+actual+". Verify pixel size and camera calibration before analysis.";
    }

    public String preset(String name,boolean apply) throws Exception {
        idle();
        String[] parts=name.split("=",-1);
        require(parts.length==2,"Use preset group = name.");
        String group=match(core.getAvailableConfigGroups(),parts[0].trim());
        String preset=match(core.getAvailableConfigs(group),parts[1].trim());
        Configuration config=core.getConfigData(group,preset);
        require(config.size()>0&&config.size()<=12,"Inspect this preset in Micro-Manager.");
        StringBuilder plan=new StringBuilder(group+" = "+preset);
        for(int i=0;i<config.size();i++){
            PropertySetting s=config.getSetting(i);
            String id=s.getDeviceLabel(), p=s.getPropertyName();
            DeviceType type=core.getDeviceType(id);
            require((type==DeviceType.StateDevice && ("State".equals(p)||"Label".equals(p)))||
                type==DeviceType.MagnifierDevice,"Only state selectors and magnifiers are supported. Inspect other presets in Micro-Manager.");
            require(!core.deviceBusy(id)&&!core.isPropertyReadOnly(id,p),"Preset device busy or read-only.");
            plan.append("\n").append(id).append(" · ").append(p).append(" · ").append(core.getProperty(id,p))
                .append(" → ").append(s.getPropertyValue());
        }
        if(!apply)return plan.toString();
        core.setConfig(group,preset);
        core.waitForConfig(group,preset);
        SwingUtilities.invokeLater(()->studio.app().refreshGUI());
        require(preset.equals(core.getCurrentConfig(group)),"Preset readback did not match.");
        double px=core.getPixelSizeUm();
        return group+" = "+preset+". "+(px>0?num(px*1000)+" nm/px. Verify the analysis pixel size.":"Check pixel calibration.");
    }
}
