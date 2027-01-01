package com.morg.kechimochi

import android.app.Activity
import android.content.Intent
import android.provider.Settings
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class QueryUsageArgs {
  var packageNames: List<String> = emptyList()
  lateinit var startDate: String
  lateinit var endDate: String
}

/**
 * Tracked App Time — Android automatic collection bridge (soft-fork feature).
 *
 * Reads per-app foreground time (via [UsageStatsReader]) for the packages the
 * user chose to track, bucketed by local calendar day, and reports whether the
 * "Usage access" special permission is currently granted so the Rust side can
 * surface a revoked state (spec §3.8) rather than silently showing zeroes.
 */
@TauriPlugin
class UsageStatsPlugin(private val activity: Activity) : Plugin(activity) {

  @Command
  fun queryUsage(invoke: Invoke) {
    val args = invoke.parseArgs(QueryUsageArgs::class.java)
    val result = JSObject()

    if (!UsageStatsReader.hasUsageAccess(activity)) {
      result.put("permissionGranted", false)
      result.put("usages", JSArray())
      invoke.resolve(result)
      return
    }

    val usages = JSArray()
    for (day in UsageStatsReader.query(activity, args.packageNames, args.startDate, args.endDate)) {
      val entry = JSObject()
      entry.put("packageName", day.packageName)
      entry.put("date", day.date)
      entry.put("minutes", day.minutes)
      usages.put(entry)
    }

    result.put("permissionGranted", true)
    result.put("usages", usages)
    invoke.resolve(result)
  }

  /** Launchable apps on the device (label + package), for the "Add app" picker. */
  @Command
  fun listInstalledApps(invoke: Invoke) {
    val pm = activity.packageManager
    val launcher = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
    val apps = pm.queryIntentActivities(launcher, 0)
      .map { it.activityInfo.applicationInfo }
      .filter { it.packageName != activity.packageName }
      .distinctBy { it.packageName }
      .map { info -> info.packageName to pm.getApplicationLabel(info).toString() }
      .sortedBy { (_, label) -> label.lowercase() }

    val list = JSArray()
    for ((packageName, label) in apps) {
      val entry = JSObject()
      entry.put("packageName", packageName)
      entry.put("label", label)
      list.put(entry)
    }
    val result = JSObject()
    result.put("apps", list)
    invoke.resolve(result)
  }

  @Command
  fun openUsageAccessSettings(invoke: Invoke) {
    val intent = Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS)
    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    activity.startActivity(intent)
    invoke.resolve()
  }
}
