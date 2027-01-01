package com.morg.kechimochi

import android.app.AppOpsManager
import android.app.usage.UsageStatsManager
import android.content.Context
import android.os.Build
import android.os.Process
import java.util.Calendar

/**
 * Tracked App Time — reads per-app foreground time from `UsageStatsManager`
 * (soft-fork feature). Shared by the in-app [UsageStatsPlugin] and the
 * background [UsageCollectionWorker] so both measure usage identically.
 *
 * It only ever queries the packages passed in (spec §3.9 privacy discipline).
 */
object UsageStatsReader {

  data class DayUsage(val packageName: String, val date: String, val minutes: Long)

  private const val DAY_MS = 24L * 60L * 60L * 1000L

  /** Whether the "Usage access" special permission is currently granted. */
  fun hasUsageAccess(context: Context): Boolean {
    val appOps = context.getSystemService(Context.APP_OPS_SERVICE) as AppOpsManager
    val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      appOps.unsafeCheckOpNoThrow(
        AppOpsManager.OPSTR_GET_USAGE_STATS,
        Process.myUid(),
        context.packageName,
      )
    } else {
      @Suppress("DEPRECATION")
      appOps.checkOpNoThrow(
        AppOpsManager.OPSTR_GET_USAGE_STATS,
        Process.myUid(),
        context.packageName,
      )
    }
    return mode == AppOpsManager.MODE_ALLOWED
  }

  /**
   * Foreground minutes of each requested package for every local calendar day
   * in [startDate, endDate] (`YYYY-MM-DD`, inclusive). Days with no usage are
   * omitted.
   */
  fun query(
    context: Context,
    packageNames: Collection<String>,
    startDate: String,
    endDate: String,
  ): List<DayUsage> {
    val usageStatsManager =
      context.getSystemService(Context.USAGE_STATS_SERVICE) as UsageStatsManager
    val wanted = packageNames.toHashSet()
    val usages = mutableListOf<DayUsage>()

    var cursor = dayStartMillis(startDate)
    val endExclusive = dayStartMillis(endDate) + DAY_MS
    while (cursor < endExclusive) {
      val dayEnd = cursor + DAY_MS
      val aggregated = usageStatsManager.queryAndAggregateUsageStats(cursor, dayEnd)
      val dayLabel = labelForMillis(cursor)
      for (packageName in wanted) {
        val stats = aggregated[packageName] ?: continue
        val minutes = stats.totalTimeInForeground / 60_000L
        if (minutes > 0) {
          usages.add(DayUsage(packageName, dayLabel, minutes))
        }
      }
      cursor = dayEnd
    }
    return usages
  }

  /** Local-midnight millis for a `YYYY-MM-DD` date (start of that calendar day). */
  private fun dayStartMillis(date: String): Long {
    val parts = date.split("-")
    val calendar = Calendar.getInstance()
    calendar.clear()
    calendar.set(parts[0].toInt(), parts[1].toInt() - 1, parts[2].toInt(), 0, 0, 0)
    return calendar.timeInMillis
  }

  private fun labelForMillis(millis: Long): String {
    val calendar = Calendar.getInstance()
    calendar.timeInMillis = millis
    val year = calendar.get(Calendar.YEAR)
    val month = calendar.get(Calendar.MONTH) + 1
    val day = calendar.get(Calendar.DAY_OF_MONTH)
    return String.format("%04d-%02d-%02d", year, month, day)
  }
}
