package com.gamma.iot.dev;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbManager;
import android.os.Build;
import android.util.Base64;
import android.webkit.JavascriptInterface;

import com.hoho.android.usbserial.driver.UsbSerialDriver;
import com.hoho.android.usbserial.driver.UsbSerialPort;
import com.hoho.android.usbserial.driver.UsbSerialProber;
import com.hoho.android.usbserial.util.SerialInputOutputManager;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.util.List;

/** Gives the app's own page a serial port over the USB cable. Android asks the user before each new board. */
final class UsbBridge {
    interface Events { void send(JSONObject event); }

    private static final String PERMISSION = "com.gamma.iot.dev.USB_PERMISSION";
    private final Activity activity;
    private final UsbManager usb;
    private final Events events;
    private UsbSerialPort port;
    private SerialInputOutputManager reader;
    private int wantedBaud;

    private final BroadcastReceiver receiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            UsbDevice device = intent.getParcelableExtra(UsbManager.EXTRA_DEVICE);
            if (PERMISSION.equals(intent.getAction())) {
                if (device != null && usb.hasPermission(device)) connect(device);
                else opened("USB access was not allowed.");
            } else if (UsbManager.ACTION_USB_DEVICE_DETACHED.equals(intent.getAction())) {
                synchronized (UsbBridge.this) {
                    if (port == null || device == null || !device.equals(port.getDevice())) return;
                }
                lost();
            }
        }
    };

    UsbBridge(Activity activity, Events events) {
        this.activity = activity;
        this.events = events;
        usb = (UsbManager) activity.getSystemService(Context.USB_SERVICE);
        // The system broadcast needs an exported receiver on some versions; both actions are re-checked against UsbManager.
        IntentFilter detached = new IntentFilter(UsbManager.ACTION_USB_DEVICE_DETACHED);
        IntentFilter permission = new IntentFilter(PERMISSION);
        if (Build.VERSION.SDK_INT >= 33) {
            activity.registerReceiver(receiver, detached, Context.RECEIVER_NOT_EXPORTED);
            activity.registerReceiver(receiver, permission, Context.RECEIVER_NOT_EXPORTED);
        } else {
            activity.registerReceiver(receiver, detached);
            activity.registerReceiver(receiver, permission);
        }
    }

    void destroy() {
        activity.unregisterReceiver(receiver);
        close();
    }

    private static JSONObject event(String type) {
        try { return new JSONObject().put("type", type); } catch (JSONException impossible) { throw new AssertionError(impossible); }
    }

    private void opened(String error) {
        JSONObject e = event("open");
        try { if (error != null) e.put("error", error); } catch (JSONException impossible) { throw new AssertionError(impossible); }
        events.send(e);
    }

    private void lost() {
        close();
        events.send(event("lost"));
    }

    private List<UsbSerialDriver> drivers() {
        return UsbSerialProber.getDefaultProber().findAllDrivers(usb);
    }

    @JavascriptInterface
    public String list() throws JSONException {
        JSONArray out = new JSONArray();
        for (UsbSerialDriver driver : drivers()) {
            UsbDevice d = driver.getDevice();
            JSONObject o = new JSONObject().put("id", d.getDeviceId()).put("vid", d.getVendorId()).put("pid", d.getProductId());
            out.put(o);
        }
        return out.toString();
    }

    @JavascriptInterface
    public void open(int deviceId, int baud) {
        if (baud < 300 || baud > 3000000) { opened("Unsupported speed."); return; }
        wantedBaud = baud;
        for (UsbSerialDriver driver : drivers()) {
            UsbDevice device = driver.getDevice();
            if (device.getDeviceId() != deviceId) continue;
            if (usb.hasPermission(device)) { connect(device); return; }
            Intent intent = new Intent(PERMISSION).setPackage(activity.getPackageName());
            int flags = Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0;   // Android fills in the answer
            usb.requestPermission(device, PendingIntent.getBroadcast(activity, 0, intent, flags));
            return;
        }
        opened("The board is no longer connected.");
    }

    private void connect(UsbDevice device) {
        String error = null;
        synchronized (this) {
            closeQuietly();
            UsbSerialDriver driver = UsbSerialProber.getDefaultProber().probeDevice(device);
            UsbDeviceConnection connection = driver == null ? null : usb.openDevice(device);
            if (connection == null) {
                error = "Could not open the USB port. Unplug the board and try again.";
            } else {
                UsbSerialPort p = driver.getPorts().get(0);
                try {
                    p.open(connection);
                    p.setParameters(wantedBaud, 8, UsbSerialPort.STOPBITS_1, UsbSerialPort.PARITY_NONE);
                    port = p;
                    SerialInputOutputManager io = new SerialInputOutputManager(p, new SerialInputOutputManager.Listener() {
                        @Override
                        public void onNewData(byte[] data) {
                            JSONObject e = event("data");
                            try { e.put("b64", Base64.encodeToString(data, Base64.NO_WRAP)); } catch (JSONException impossible) { return; }
                            events.send(e);
                        }

                        @Override
                        public void onRunError(Exception failure) {
                            synchronized (UsbBridge.this) { if (port != p) return; }
                            lost();
                        }
                    });
                    reader = io;
                    io.start();
                } catch (IOException | RuntimeException failure) {
                    port = null;
                    try { p.close(); } catch (IOException ignored) { }
                    error = "Could not open the USB port: " + failure.getMessage();
                }
            }
        }
        opened(error);
    }

    /** All of these return "" when they worked, otherwise the reason. */
    @JavascriptInterface
    public synchronized String write(String b64) {
        if (port == null) return "The board is not connected.";
        try {
            port.write(Base64.decode(b64, Base64.DEFAULT), 5000);
            return "";
        } catch (IOException | IllegalArgumentException failure) {
            return "Writing to the board failed: " + failure.getMessage();
        }
    }

    /** 1 = on, 0 = off, -1 = leave as it is. */
    @JavascriptInterface
    public synchronized String setSignals(int dtr, int rts) {
        if (port == null) return "The board is not connected.";
        try {
            if (dtr >= 0) port.setDTR(dtr == 1);
            if (rts >= 0) port.setRTS(rts == 1);
            return "";
        } catch (IOException | UnsupportedOperationException failure) {
            return "The USB adapter refused a control signal: " + failure.getMessage();
        }
    }

    @JavascriptInterface
    public synchronized String setBaud(int baud) {
        if (port == null) return "The board is not connected.";
        try {
            port.setParameters(baud, 8, UsbSerialPort.STOPBITS_1, UsbSerialPort.PARITY_NONE);
            return "";
        } catch (IOException | RuntimeException failure) {
            return "Could not change speed: " + failure.getMessage();
        }
    }

    @JavascriptInterface
    public synchronized void close() { closeQuietly(); }

    private void closeQuietly() {
        UsbSerialPort old = port;
        port = null;
        if (reader != null) { reader.stop(); reader = null; }
        if (old != null) try { old.close(); } catch (IOException ignored) { }
    }
}
