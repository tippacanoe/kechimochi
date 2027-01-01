package com.morg.kechimochi

import android.content.Context
import android.util.Log
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequest
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * Rust entry points for background collection (`usage_collection::android_jni`).
 * Both take the app data directory and return JSON: the result, or
 * `{"error": "..."}`.
 */
object UsageNative {
  init {
    System.loadLibrary("kechimochi_lib")
  }

  /** `{"packages": [...], "startDate": "...", "endDate": "..."}` */
  external fun collectionPlan(dataDir: String): String

  /** Ingests a JSON array of `{packageName, date, minutes}`; returns `{"updated": n}`. */
  external fun ingestUsage(dataDir: String, usagesJson: String): String
}

/**
 * Tracked App Time — periodic background collection (soft-fork feature).
 *
 * Keeps tracked app totals current while the app is closed. The worker reads
 * usage with the same [UsageStatsReader] as the in-app refresh and hands it to
 * Rust, which owns every database write. Failures are logged and the run ends;
 * the next period simply tries again, and each run backfills several days.
 */
class UsageCollectionWorker(context: Context, params: WorkerParameters) :
  Worker(context, params) {

  override fun doWork(): Result {
    val context = applicationContext
    if (!UsageStatsReader.hasUsageAccess(context)) {
      Log.d(TAG, "Usage access not granted; skipping")
      return Result.success()
    }
    try {
      val dataDir = context.dataDir.absolutePath
      val plan = JSONObject(UsageNative.collectionPlan(dataDir))
      if (plan.has("error")) {
        Log.w(TAG, "No collection plan: ${plan.getString("error")}")
        return Result.success()
      }

      val packagesJson = plan.getJSONArray("packages")
      val packages = (0 until packagesJson.length()).map { packagesJson.getString(it) }
      if (packages.isEmpty()) {
        Log.d(TAG, "No auto-tracked apps; skipping")
        return Result.success()
      }

      val usages = JSONArray()
      for (day in UsageStatsReader.query(
        context,
        packages,
        plan.getString("startDate"),
        plan.getString("endDate"),
      )) {
        usages.put(
          JSONObject()
            .put("packageName", day.packageName)
            .put("date", day.date)
            .put("minutes", day.minutes),
        )
      }

      val outcome = JSONObject(UsageNative.ingestUsage(dataDir, usages.toString()))
      if (outcome.has("error")) {
        Log.w(TAG, "Ingest failed: ${outcome.getString("error")}")
      } else {
        Log.i(TAG, "Collected usage; ${outcome.optInt("updated")} entries changed")
      }
    } catch (error: Throwable) {
      // Includes UnsatisfiedLinkError: never crash the process from a worker.
      Log.e(TAG, "Background usage collection failed", error)
    }
    return Result.success()
  }

  companion object {
    private const val TAG = "UsageCollectionWorker"
    private const val WORK_NAME = "tracked-app-usage-collection"
    private const val INTERVAL_HOURS = 1L

    /** Schedule (or keep) the periodic job. Safe to call on every launch. */
    fun schedule(context: Context) {
      val request = PeriodicWorkRequest.Builder(
        UsageCollectionWorker::class.java,
        INTERVAL_HOURS,
        TimeUnit.HOURS,
      ).build()
      WorkManager.getInstance(context).enqueueUniquePeriodicWork(
        WORK_NAME,
        ExistingPeriodicWorkPolicy.UPDATE,
        request,
      )
    }
  }
}
