package org.kjamartens.websmlm.streaming;

// Standalone, no microscope, GUI or additional test dependencies.
public final class OperatorControlTest {
    private static final String PREFIX = "control abcdef012345abcdef012345 ";
    private static class Fake implements OperatorControl.Device {
        double x = 25.0, y = 30.0;
        boolean live, acquiring, busy;
        int moves, toggles;
        public boolean acquiring() { return acquiring; }
        public boolean live() { return live; }
        public void live(boolean on) { live = on; toggles++; }
        public String stage() { return "demo"; }
        public boolean busy(String id) { return busy; }
        public double x(String id) { return x; }
        public double y(String id) { return y; }
        public void move(String id, double dx, double dy) { x += dx; y += dy; moves++; }
    }
    private static void check(boolean ok) {
        if (!ok) throw new AssertionError();
    }
    public static void main(String[] args) throws Exception {
        check(OperatorControl.localOrigin("http://127.0.0.1:8080"));
        check(!OperatorControl.localOrigin("https://localhost.invalid"));
        check(!OperatorControl.localOrigin(null));
        Fake d = new Fake();
        for (String op : new String[]{"focus 2","left 0","on 1","right 10.1","up 1.0001","down -3","off 0 extra"}) {
            check("refused".equals(OperatorControl.run(PREFIX + op,d,()->true,t->{throw new AssertionError(t);})));
        }
        check("refused".equals(OperatorControl.run(PREFIX+"on 0",d,()->true,t->false)));
        check("refused".equals(OperatorControl.run(PREFIX+"left 1",d,()->true,t->{d.y++;return true;})));
        final boolean[] active = {true};
        check("refused".equals(OperatorControl.run(PREFIX+"left 1",d,()->active[0],t->{active[0]=false;return true;})));
        d.busy = true;
        check("busy".equals(OperatorControl.run(PREFIX+"right 1",d,()->true,t->true)));
        d.busy = false;
        d.acquiring = true;
        check("busy".equals(OperatorControl.run(PREFIX+"on 0",d,()->true,t->true)));
        d.acquiring = false;
        check(d.toggles==0 && d.moves==0);
        check("on".equals(OperatorControl.run(PREFIX+"on 0",d,()->true,t->true)));
        check("off".equals(OperatorControl.run(PREFIX+"off 0",d,()->true,t->true)));
        check("delta -0.5 0.0".equals(OperatorControl.run(PREFIX+"left 0.5",d,()->true,t->true)));
        check("delta 0.0 10.0".equals(OperatorControl.run(PREFIX+"up 10",d,()->true,t->true)));
        check(d.toggles==2 && !d.live && d.moves==2 && d.x==24.5 && d.y==41);
        System.out.println("Operator control tests passed with a simulated device.");
    }
}
