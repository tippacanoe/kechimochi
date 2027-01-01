//! Tracked App Time — Android usage ingestion shared by every collection path
//! (soft-fork feature).
//!
//! Two callers feed collected per-app/day totals through here:
//! - the in-app `refresh_tracked_app_usage` command, which holds the app's
//!   shared connection mutex; and
//! - the WorkManager background worker, which runs while the UI may be closed
//!   and reaches Rust over JNI (see [`android_jni`]). It opens its own
//!   connection to the database bundle.
//!
//! Both go through [`ingest_collected_usage`], so one code path decides what is
//! written and when sync is marked dirty.

use std::collections::HashMap;
use std::path::Path;

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::{db, sync_state, tracked_app_time};

/// Days (including today) each collection run backfills. Android's retained
/// `UsageStatsManager` daily history comfortably covers roughly a week.
pub const USAGE_BACKFILL_DAYS: i64 = 8;

/// One app's foreground minutes on one local calendar day, as reported by the
/// Android `UsageStatsManager` bridge.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectedUsage {
    pub package_name: String,
    pub date: String,
    pub minutes: i64,
}

/// What a collector should query: the tracked packages and the day range.
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CollectionPlan {
    pub packages: Vec<String>,
    pub start_date: String,
    pub end_date: String,
}

/// `(start, end)` local dates covering `days` days ending on `today`.
pub fn backfill_range(today: chrono::NaiveDate, days: i64) -> (String, String) {
    let start = today - chrono::Duration::days((days - 1).max(0));
    (start.format("%Y-%m-%d").to_string(), today.format("%Y-%m-%d").to_string())
}

/// Upsert a batch of collected usage in one transaction and return how many
/// rows actually changed. Usage for packages that are no longer auto-tracked is
/// ignored. `mark_dirty` runs only when something changed, before the commit,
/// so a failed marker rolls the batch back instead of leaving it unsynced.
pub fn ingest_collected_usage<F>(
    conn: &mut Connection,
    usages: &[CollectedUsage],
    device_id: &str,
    mark_dirty: F,
) -> Result<usize, String>
where
    F: FnOnce() -> Result<(), String>,
{
    let uid_by_package: HashMap<String, String> = tracked_app_time::auto_tracking_packages(conn)
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|(uid, package)| (package, uid))
        .collect();

    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let mut changed = 0usize;
    for usage in usages {
        if let Some(app_uid) = uid_by_package.get(&usage.package_name) {
            let wrote = tracked_app_time::upsert_auto_usage_entry(
                &tx,
                app_uid,
                &usage.date,
                usage.minutes,
                device_id,
            )
            .map_err(|e| e.to_string())?;
            if wrote {
                changed += 1;
            }
        }
    }
    if changed > 0 {
        mark_dirty()?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(changed)
}

/// The packages and day range a background collection run should query.
pub fn background_collection_plan(
    app_dir: &Path,
    today: chrono::NaiveDate,
) -> Result<CollectionPlan, String> {
    let conn = db::open_current_bundle(app_dir).map_err(|e| e.to_string())?;
    let packages = tracked_app_time::auto_tracking_packages(&conn)
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|(_, package)| package)
        .collect();
    let (start_date, end_date) = backfill_range(today, USAGE_BACKFILL_DAYS);
    Ok(CollectionPlan {
        packages,
        start_date,
        end_date,
    })
}

/// Ingest usage collected by the background worker, outside the app's shared
/// connection. The worker can't take the app's database mutex, so sync is
/// marked dirty again after the commit: a sync finalizing concurrently on the
/// app's own connection may have written Clean over the first marker.
pub fn background_ingest(app_dir: &Path, usages: &[CollectedUsage]) -> Result<usize, String> {
    let mut conn = db::open_current_bundle(app_dir).map_err(|e| e.to_string())?;
    let device_id = sync_state::get_or_create_device_id(app_dir)?;
    let changed = ingest_collected_usage(&mut conn, usages, &device_id, || {
        sync_state::mark_sync_dirty_if_configured(app_dir).map(|_| ())
    })?;
    if changed > 0 {
        sync_state::mark_sync_dirty_if_configured(app_dir)?;
    }
    Ok(changed)
}

/// JNI entry points for `com.morg.kechimochi.UsageNative`, called by the
/// WorkManager worker. Each returns a JSON string: the result on success, or
/// `{"error": "..."}` (never a Java exception), so the worker can log and move on.
#[cfg(target_os = "android")]
pub mod android_jni {
    use std::path::PathBuf;

    use jni::objects::{JObject, JString};
    use jni::sys::jstring;
    use jni::JNIEnv;

    use super::{background_collection_plan, background_ingest, CollectedUsage};

    fn error_json(message: impl std::fmt::Display) -> String {
        serde_json::json!({ "error": message.to_string() }).to_string()
    }

    /// Run `operation` on the Java string arguments, converting errors and
    /// panics to an error JSON (a panic must not unwind across the FFI boundary).
    fn respond<F>(env: &mut JNIEnv, args: &[&JString], operation: F) -> jstring
    where
        F: FnOnce(Vec<String>) -> Result<String, String> + std::panic::UnwindSafe,
    {
        let mut decoded = Vec::with_capacity(args.len());
        for arg in args {
            match env.get_string(arg) {
                Ok(value) => decoded.push(String::from(value)),
                Err(error) => return to_jstring(env, error_json(error)),
            }
        }
        let body = match std::panic::catch_unwind(|| operation(decoded)) {
            Ok(Ok(body)) => body,
            Ok(Err(error)) => error_json(error),
            Err(_) => error_json("Background usage collection panicked"),
        };
        to_jstring(env, body)
    }

    fn to_jstring(env: &mut JNIEnv, body: String) -> jstring {
        env.new_string(body)
            .map(|value| value.into_raw())
            .unwrap_or(std::ptr::null_mut())
    }

    #[no_mangle]
    pub extern "system" fn Java_com_morg_kechimochi_UsageNative_collectionPlan<'local>(
        mut env: JNIEnv<'local>,
        _this: JObject<'local>,
        data_dir: JString<'local>,
    ) -> jstring {
        respond(&mut env, &[&data_dir], |args| {
            let today = chrono::Local::now().date_naive();
            let plan = background_collection_plan(&PathBuf::from(&args[0]), today)?;
            serde_json::to_string(&plan).map_err(|e| e.to_string())
        })
    }

    #[no_mangle]
    pub extern "system" fn Java_com_morg_kechimochi_UsageNative_ingestUsage<'local>(
        mut env: JNIEnv<'local>,
        _this: JObject<'local>,
        data_dir: JString<'local>,
        usages_json: JString<'local>,
    ) -> jstring {
        respond(&mut env, &[&data_dir, &usages_json], |args| {
            let usages: Vec<CollectedUsage> =
                serde_json::from_str(&args[1]).map_err(|e| e.to_string())?;
            let updated = background_ingest(&PathBuf::from(&args[0]), &usages)?;
            Ok(serde_json::json!({ "updated": updated }).to_string())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tracked_app_time::{add_tracked_app, get_tracked_app_total_minutes, TrackedApp};
    use std::cell::Cell;

    fn temp_app_dir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("kechimochi-usage-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn tracked(conn: &Connection, name: &str, package: Option<&str>) {
        add_tracked_app(
            conn,
            &TrackedApp {
                id: None,
                uid: None,
                display_name: name.to_string(),
                android_package_name: package.map(str::to_string),
                icon: None,
                auto_tracking_enabled: package.is_some(),
                manual_entry_enabled: true,
                created_at: None,
                archived: false,
            },
        )
        .unwrap();
    }

    fn usage(package: &str, date: &str, minutes: i64) -> CollectedUsage {
        CollectedUsage {
            package_name: package.to_string(),
            date: date.to_string(),
            minutes,
        }
    }

    #[test]
    fn backfill_range_spans_the_requested_days() {
        let today = chrono::NaiveDate::from_ymd_opt(2026, 10, 25).unwrap();
        assert_eq!(
            backfill_range(today, 8),
            ("2026-10-18".to_string(), "2026-10-25".to_string())
        );
        assert_eq!(
            backfill_range(today, 1),
            ("2026-10-25".to_string(), "2026-10-25".to_string())
        );
    }

    #[test]
    fn ingest_counts_only_changes_and_marks_dirty_only_then() {
        let dir = temp_app_dir();
        let mut conn = db::init_db(dir.clone(), None).unwrap();
        tracked(&conn, "AnkiDroid", Some("com.ichi2.anki"));
        tracked(&conn, "Paper", None);

        let batch = vec![
            usage("com.ichi2.anki", "2026-10-24", 30),
            usage("com.ichi2.anki", "2026-10-25", 12),
            // Not tracked: ignored.
            usage("com.example.other", "2026-10-25", 99),
        ];
        let marks = Cell::new(0);
        let mark = || {
            marks.set(marks.get() + 1);
            Ok(())
        };
        assert_eq!(ingest_collected_usage(&mut conn, &batch, "dev-A", mark).unwrap(), 2);
        assert_eq!(marks.get(), 1);
        assert_eq!(get_tracked_app_total_minutes(&conn, "2026-10-25").unwrap(), 12);

        // Same totals again: nothing written, sync not marked.
        let mark = || {
            marks.set(marks.get() + 1);
            Ok(())
        };
        assert_eq!(ingest_collected_usage(&mut conn, &batch, "dev-A", mark).unwrap(), 0);
        assert_eq!(marks.get(), 1);

        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn ingest_rolls_back_when_marking_dirty_fails() {
        let dir = temp_app_dir();
        let mut conn = db::init_db(dir.clone(), None).unwrap();
        tracked(&conn, "AnkiDroid", Some("com.ichi2.anki"));

        let batch = vec![usage("com.ichi2.anki", "2026-10-25", 12)];
        let result =
            ingest_collected_usage(&mut conn, &batch, "dev-A", || Err("disk full".to_string()));
        assert!(result.is_err());
        assert_eq!(get_tracked_app_total_minutes(&conn, "2026-10-25").unwrap(), 0);

        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn background_paths_read_and_write_the_bundle_on_disk() {
        let dir = temp_app_dir();
        {
            let conn = db::init_db(dir.clone(), None).unwrap();
            tracked(&conn, "AnkiDroid", Some("com.ichi2.anki"));
        }

        let today = chrono::NaiveDate::from_ymd_opt(2026, 10, 25).unwrap();
        let plan = background_collection_plan(&dir, today).unwrap();
        assert_eq!(
            plan,
            CollectionPlan {
                packages: vec!["com.ichi2.anki".to_string()],
                start_date: "2026-10-18".to_string(),
                end_date: "2026-10-25".to_string(),
            }
        );

        let batch = vec![usage("com.ichi2.anki", "2026-10-25", 20)];
        assert_eq!(background_ingest(&dir, &batch).unwrap(), 1);
        assert_eq!(background_ingest(&dir, &batch).unwrap(), 0);

        let conn = db::open_current_bundle(&dir).unwrap();
        assert_eq!(get_tracked_app_total_minutes(&conn, "2026-10-25").unwrap(), 20);

        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn background_paths_refuse_a_missing_bundle() {
        let dir = temp_app_dir();
        let today = chrono::NaiveDate::from_ymd_opt(2026, 10, 25).unwrap();
        assert!(background_collection_plan(&dir, today).is_err());
        assert!(background_ingest(&dir, &[usage("com.ichi2.anki", "2026-10-25", 5)]).is_err());
        // Refusing must not create database files as a side effect.
        assert!(!dir.join("kechimochi_user.db").exists());
        std::fs::remove_dir_all(dir).ok();
    }
}
