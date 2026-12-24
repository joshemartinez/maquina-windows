package dev.maquina.android;

import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.drawable.Drawable;
import android.os.Looper;
import android.util.Base64;

import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * Maquina's helper inside Android: lists the apps that have an icon in the launcher, each with its name, whether it
 * came with the system, when it was last installed or updated, and its real icon as a PNG (adaptive icons drawn with
 * the device's own shape). Run with app_process from ADB; one app per line, fields separated by tabs.
 */
public final class Apps {
    private Apps() {}

    public static void main(String[] args) throws Exception {
        int size = args.length > 0 ? Integer.parseInt(args[0]) : 128;
        if (Looper.getMainLooper() == null) {
            Looper.prepareMainLooper();
        }
        Class<?> threadClass = Class.forName("android.app.ActivityThread");
        Object thread = threadClass.getMethod("systemMain").invoke(null);
        Context context = (Context) threadClass.getMethod("getSystemContext").invoke(thread);
        PackageManager pm = context.getPackageManager();

        Intent launcher = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
        List<ResolveInfo> found = pm.queryIntentActivities(launcher, 0);
        Set<String> seen = new HashSet<>();
        PrintStream out = new PrintStream(System.out, false, "UTF-8");
        for (ResolveInfo info : found) {
            String pkg = info.activityInfo.packageName;
            if (!seen.add(pkg)) continue;
            ApplicationInfo app = info.activityInfo.applicationInfo;
            boolean system = (app.flags & ApplicationInfo.FLAG_SYSTEM) != 0;
            long updated = 0;
            try {
                updated = pm.getPackageInfo(pkg, 0).lastUpdateTime;
            } catch (Exception ignored) {
            }
            String label = String.valueOf(info.loadLabel(pm)).replace('\t', ' ').replace('\n', ' ').trim();
            String icon = "";
            try {
                icon = png(info.loadIcon(pm), size);
            } catch (Throwable ignored) {
            }
            out.println(pkg + "\t" + (system ? 1 : 0) + "\t" + updated + "\t" + label + "\t" + icon);
        }
        out.flush();
        System.exit(0);
    }

    private static String png(Drawable drawable, int size) {
        Bitmap bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(bitmap);
        drawable.setBounds(0, 0, size, size);
        drawable.draw(canvas);
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        bitmap.compress(Bitmap.CompressFormat.PNG, 100, bytes);
        bitmap.recycle();
        return Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP);
    }
}
