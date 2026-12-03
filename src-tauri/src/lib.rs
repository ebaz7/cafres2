#![allow(dead_code)]
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream, UdpSocket};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

const TABLES: &[&str] = &[
    "settings",
    "categories",
    "menuItems",
    "customers",
    "orders",
    "accounts",
    "bankAccounts",
    "persons",
    "journalVouchers",
    "cheques",
    "rawMaterials",
    "inventoryTransactions",
    "productionRecipes",
    "kitchenProductions",
    "cashClosures",
    "fiscalYears",
    "appUsers",
];

struct AppServerState {
    data_dir: PathBuf,
    db_file: PathBuf,
    port_file: PathBuf,
    domain_file: PathBuf,
    active_port: u16,
    custom_domain: String,
    bound_ports: HashSet<u16>,
    db_state: Value,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn value_to_key_str(v: &Value) -> Option<String> {
    match v {
        Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn get_record_key(table_name: &str, item: &Value) -> Option<String> {
    let obj = item.as_object()?;
    match table_name {
        "settings" => Some("settings_singleton".to_string()),
        "orders" => obj
            .get("invoiceNumber")
            .and_then(value_to_key_str)
            .or_else(|| obj.get("id").and_then(value_to_key_str)),
        "journalVouchers" => obj
            .get("voucherNumber")
            .and_then(value_to_key_str)
            .or_else(|| obj.get("id").and_then(value_to_key_str)),
        "customers" => obj
            .get("phone")
            .and_then(value_to_key_str)
            .or_else(|| obj.get("id").and_then(value_to_key_str)),
        "cashClosures" => obj
            .get("dateLabel")
            .and_then(value_to_key_str)
            .or_else(|| obj.get("closedAt").and_then(value_to_key_str))
            .or_else(|| obj.get("id").and_then(value_to_key_str)),
        "kitchenProductions" => obj
            .get("batchNumber")
            .and_then(value_to_key_str)
            .or_else(|| obj.get("id").and_then(value_to_key_str)),
        "categories" | "menuItems" | "rawMaterials" => obj
            .get("id")
            .and_then(value_to_key_str)
            .or_else(|| obj.get("name").and_then(value_to_key_str)),
        "bankAccounts" => obj.get("id").and_then(value_to_key_str).or_else(|| {
            let b_name = obj.get("bankName").and_then(value_to_key_str)?;
            let card = obj
                .get("cardNumber")
                .and_then(value_to_key_str)
                .unwrap_or_default();
            Some(format!("{}_{}", b_name, card))
        }),
        "persons" => obj.get("id").and_then(value_to_key_str).or_else(|| {
            let p_name = obj.get("name").and_then(value_to_key_str)?;
            let role = obj
                .get("role")
                .and_then(value_to_key_str)
                .unwrap_or_default();
            Some(format!("{}_{}", p_name, role))
        }),
        "cheques" => obj
            .get("chequeNumber")
            .and_then(value_to_key_str)
            .or_else(|| obj.get("id").and_then(value_to_key_str)),
        "productionRecipes" => obj
            .get("menuItemId")
            .and_then(value_to_key_str)
            .or_else(|| obj.get("id").and_then(value_to_key_str)),
        "inventoryTransactions" => obj.get("id").and_then(value_to_key_str).or_else(|| {
            let m_id = obj
                .get("materialId")
                .and_then(value_to_key_str)
                .unwrap_or_default();
            let dt = obj
                .get("date")
                .and_then(value_to_key_str)
                .unwrap_or_default();
            let tp = obj
                .get("type")
                .and_then(value_to_key_str)
                .unwrap_or_default();
            Some(format!("{}_{}_{}", m_id, dt, tp))
        }),
        "accounts" => obj
            .get("code")
            .and_then(value_to_key_str)
            .or_else(|| obj.get("id").and_then(value_to_key_str)),
        "fiscalYears" => obj
            .get("code")
            .and_then(value_to_key_str)
            .or_else(|| obj.get("id").and_then(value_to_key_str)),
        "appUsers" => obj
            .get("username")
            .and_then(value_to_key_str)
            .or_else(|| obj.get("id").and_then(value_to_key_str)),
        _ => obj
            .get("id")
            .and_then(value_to_key_str)
            .or_else(|| obj.get("code").and_then(value_to_key_str))
            .or_else(|| obj.get("name").and_then(value_to_key_str)),
    }
}

fn get_record_timestamp(item: &Value) -> u64 {
    if let Some(obj) = item.as_object() {
        if let Some(ms) = obj.get("_updatedAtMs").and_then(|v| v.as_u64()) {
            return ms;
        }
        if let Some(ms) = obj.get("_updatedAtMs").and_then(|v| v.as_f64()) {
            if ms > 0.0 {
                return ms as u64;
            }
        }
    }
    0
}

fn is_deleted_in_map(
    table_name: &str,
    del_table: Option<&Map<String, Value>>,
    rec_key: &str,
    item: &Value,
    item_ts: u64,
) -> bool {
    let Some(map) = del_table else {
        return false;
    };
    let mut del_at = map.get(rec_key).and_then(|v| v.as_u64()).unwrap_or(0);
    if let Some(obj) = item.as_object() {
        if let Some(id_str) = obj.get("id").and_then(value_to_key_str) {
            let id_colon = format!("id:{}", id_str);
            let id_underscore = format!("id_{}", id_str);
            del_at = del_at
                .max(map.get(&id_colon).and_then(|v| v.as_u64()).unwrap_or(0))
                .max(map.get(&id_underscore).and_then(|v| v.as_u64()).unwrap_or(0));
            if table_name != "orders" && table_name != "journalVouchers" {
                del_at = del_at.max(map.get(&id_str).and_then(|v| v.as_u64()).unwrap_or(0));
            }
        }
        if let Some(inv_str) = obj.get("invoiceNumber").and_then(value_to_key_str) {
            let inv_pref = format!("inv_{}", inv_str);
            del_at = del_at
                .max(map.get(&inv_str).and_then(|v| v.as_u64()).unwrap_or(0))
                .max(map.get(&inv_pref).and_then(|v| v.as_u64()).unwrap_or(0));
        }
        if let Some(vch_str) = obj.get("voucherNumber").and_then(value_to_key_str) {
            let vch_pref = format!("vch_{}", vch_str);
            del_at = del_at
                .max(map.get(&vch_str).and_then(|v| v.as_u64()).unwrap_or(0))
                .max(map.get(&vch_pref).and_then(|v| v.as_u64()).unwrap_or(0));
        }
        if let Some(name_str) = obj.get("name").and_then(value_to_key_str) {
            let name_colon = format!("name:{}", name_str);
            del_at = del_at.max(map.get(&name_colon).and_then(|v| v.as_u64()).unwrap_or(0));
        }
        if let Some(bank_str) = obj.get("bankName").and_then(value_to_key_str) {
            let bank_colon = format!("bank:{}", bank_str);
            del_at = del_at.max(map.get(&bank_colon).and_then(|v| v.as_u64()).unwrap_or(0));
        }
    }
    del_at > 0 && (item_ts == 0 || del_at >= item_ts)
}

fn merge_database_objects(existing_db: &Value, incoming_db: &Value) -> Value {
    let mut merged = Map::new();
    let empty_map = Map::new();
    let ex_obj = existing_db.as_object().unwrap_or(&empty_map);
    let inc_obj = incoming_db.as_object().unwrap_or(&empty_map);

    // 1. Merge deletedRecordsV3 tombstones
    let mut merged_deleted = Map::new();
    let ex_deleted = ex_obj
        .get("deletedRecordsV3")
        .and_then(|v| v.as_object())
        .unwrap_or(&empty_map);
    let inc_deleted = inc_obj
        .get("deletedRecordsV3")
        .and_then(|v| v.as_object())
        .unwrap_or(&empty_map);

    for &t in TABLES {
        let mut t_del = Map::new();
        if let Some(ex_t) = ex_deleted.get(t).and_then(|v| v.as_object()) {
            for (k, v) in ex_t {
                if let Some(ts) = v.as_u64() {
                    t_del.insert(k.clone(), json!(ts));
                }
            }
        }
        if let Some(inc_t) = inc_deleted.get(t).and_then(|v| v.as_object()) {
            for (k, v) in inc_t {
                if let Some(ts) = v.as_u64() {
                    let prev = t_del.get(k).and_then(|pv| pv.as_u64()).unwrap_or(0);
                    if ts > prev {
                        t_del.insert(k.clone(), json!(ts));
                    }
                }
            }
        }
        if !t_del.is_empty() {
            merged_deleted.insert(t.to_string(), Value::Object(t_del));
        }
    }

    // 2. Merge each table with tombstone filtering and chronological conflict resolution
    for &table_name in TABLES {
        let ex_arr = ex_obj
            .get(table_name)
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let inc_arr = inc_obj
            .get(table_name)
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let del_table = merged_deleted.get(table_name).and_then(|v| v.as_object());

        if table_name == "settings" {
            let ex_first = ex_arr.first().and_then(|v| v.as_object());
            let inc_first = inc_arr.first().and_then(|v| v.as_object());
            if ex_first.is_some() || inc_first.is_some() {
                let mut s_map = Map::new();
                let ex_ts = ex_arr.first().map(get_record_timestamp).unwrap_or(0);
                let inc_ts = inc_arr.first().map(get_record_timestamp).unwrap_or(0);

                if inc_ts >= ex_ts {
                    if let Some(ef) = ex_first {
                        for (k, v) in ef {
                            s_map.insert(k.clone(), v.clone());
                        }
                    }
                    if let Some(inf) = inc_first {
                        for (k, v) in inf {
                            s_map.insert(k.clone(), v.clone());
                        }
                    }
                } else {
                    if let Some(inf) = inc_first {
                        for (k, v) in inf {
                            s_map.insert(k.clone(), v.clone());
                        }
                    }
                    if let Some(ef) = ex_first {
                        for (k, v) in ef {
                            s_map.insert(k.clone(), v.clone());
                        }
                    }
                }

                // Protect bot credentials: never let empty strings wipe existing configured tokens
                let protect_keys = ["baleBotToken", "baleChatId", "telegramBotToken", "telegramChatId"];
                for &pk in &protect_keys {
                    let ef_val = ex_first.and_then(|ef| ef.get(pk));
                    let is_ef_non_empty = ef_val.and_then(|v| v.as_str()).map(|s| !s.trim().is_empty()).unwrap_or(false);
                    let is_inf_empty = inc_first.and_then(|inf| inf.get(pk)).and_then(|v| v.as_str()).map(|s| s.trim().is_empty()).unwrap_or(true);
                    if is_ef_non_empty && is_inf_empty {
                        if let Some(val) = ef_val {
                            s_map.insert(pk.to_string(), val.clone());
                        }
                    }
                }

                // Prevent default seed clients from wiping custom restaurantName or currencyUnit
                let inc_is_seed = inc_first.and_then(|inf| inf.get("_isDefaultSeed")).and_then(|v| v.as_bool()).unwrap_or(false);
                let ex_is_seed = ex_first.and_then(|ef| ef.get("_isDefaultSeed")).and_then(|v| v.as_bool()).unwrap_or(false);
                if inc_is_seed && !ex_is_seed {
                    if let Some(rn) = ex_first.and_then(|ef| ef.get("restaurantName")) {
                        s_map.insert("restaurantName".to_string(), rn.clone());
                    }
                    if let Some(cu) = ex_first.and_then(|ef| ef.get("currencyUnit")) {
                        s_map.insert("currencyUnit".to_string(), cu.clone());
                    }
                }

                s_map.insert("id".to_string(), json!(1));
                s_map.insert(
                    "_updatedAtMs".to_string(),
                    json!(std::cmp::max(ex_ts, inc_ts).max(now_ms())),
                );
                merged.insert(table_name.to_string(), json!([Value::Object(s_map)]));
            } else {
                merged.insert(table_name.to_string(), json!([]));
            }
            continue;
        }

        let mut ordered_keys: Vec<String> = Vec::new();
        let mut by_key: std::collections::HashMap<String, Value> = std::collections::HashMap::new();

        for item in ex_arr {
            if let Some(k) = get_record_key(table_name, &item) {
                let ts = get_record_timestamp(&item);
                if table_name != "fiscalYears" && is_deleted_in_map(table_name, del_table, &k, &item, ts) {
                    continue;
                }
                if !by_key.contains_key(&k) {
                    ordered_keys.push(k.clone());
                }
                by_key.insert(k, item);
            }
        }

        for item in inc_arr {
            if let Some(k) = get_record_key(table_name, &item) {
                let inc_ts = get_record_timestamp(&item);
                let inc_is_seed = item
                    .as_object()
                    .and_then(|o| o.get("_isDefaultSeed"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                    || inc_ts <= 1000;

                if table_name == "fiscalYears" && !by_key.is_empty() && inc_is_seed {
                    continue;
                }

                if table_name != "fiscalYears" && is_deleted_in_map(table_name, del_table, &k, &item, inc_ts) {
                    by_key.remove(&k);
                    continue;
                }
                if let Some(ex_item) = by_key.get(&k) {
                    if table_name == "fiscalYears" {
                        let ex_closed = ex_item
                            .as_object()
                            .map(|o| {
                                o.get("isClosed").and_then(|v| v.as_bool()).unwrap_or(false)
                                    || o.get("status").and_then(|v| v.as_str()) == Some("closed")
                            })
                            .unwrap_or(false);
                        if ex_closed {
                            continue;
                        }
                    }
                    let ex_ts = get_record_timestamp(ex_item);
                    let ex_is_seed = ex_item
                        .as_object()
                        .and_then(|o| o.get("_isDefaultSeed"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    if inc_is_seed && (!ex_is_seed || table_name == "accounts" || table_name == "fiscalYears") {
                        continue;
                    }
                    if (ex_is_seed && !inc_is_seed) || inc_ts >= ex_ts {
                        let mut merged_item = ex_item.as_object().cloned().unwrap_or_default();
                        if let Some(inc_item_obj) = item.as_object() {
                            for (ik, iv) in inc_item_obj {
                                merged_item.insert(ik.clone(), iv.clone());
                            }
                        }
                        if merged_item.get("_updatedAtMs").is_none() {
                            merged_item.insert(
                                "_updatedAtMs".to_string(),
                                json!(std::cmp::max(inc_ts, ex_ts).max(now_ms())),
                            );
                        }
                        by_key.insert(k, Value::Object(merged_item));
                    }
                } else {
                    let mut new_item = item.clone();
                    if let Some(obj) = new_item.as_object_mut() {
                        if obj.get("_updatedAtMs").is_none() {
                            obj.insert("_updatedAtMs".to_string(), json!(now_ms()));
                        }
                    }
                    ordered_keys.push(k.clone());
                    by_key.insert(k, new_item);
                }
            }
        }

        let mut final_list = Vec::new();
        for k in ordered_keys {
            if let Some(v) = by_key.remove(&k) {
                final_list.push(v);
            }
        }
        merged.insert(table_name.to_string(), Value::Array(final_list));
    }

    merged.insert(
        "deletedRecordsV3".to_string(),
        Value::Object(merged_deleted),
    );
    Value::Object(merged)
}

fn detect_local_ips() -> Vec<String> {
    let mut ips = Vec::new();
    // Primary outbound LAN IP via UDP socket connect (does not send any packets)
    if let Ok(socket) = UdpSocket::bind("0.0.0.0:0") {
        if socket.connect("8.8.8.8:80").is_ok() {
            if let Ok(local_addr) = socket.local_addr() {
                let ip = local_addr.ip().to_string();
                if !ip.starts_with("127.") && !ip.starts_with("169.254.") {
                    ips.push(ip);
                }
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        if let Ok(output) = std::process::Command::new("ipconfig")
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            let text = String::from_utf8_lossy(&output.stdout);
            for line in text.lines() {
                if line.contains("IPv4") || line.contains("IP Address") {
                    if let Some(colon_pos) = line.find(':') {
                        let ip_part = line[colon_pos + 1..].trim();
                        let clean_ip: String = ip_part
                            .chars()
                            .take_while(|c| c.is_ascii_digit() || *c == '.')
                            .collect();
                        if clean_ip.split('.').count() == 4
                            && !clean_ip.starts_with("127.")
                            && !clean_ip.starts_with("169.254.")
                            && !ips.contains(&clean_ip)
                        {
                            ips.push(clean_ip);
                        }
                    }
                }
            }
        }
    }

    ips
}

fn get_hostname() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "Windows-POS-Server".to_string())
}

fn list_windows_printers() -> Vec<String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        if let Ok(output) = std::process::Command::new("powershell")
            .args([
                "-NoProfile",
                "-Command",
                "Get-CimInstance Win32_Printer | Select-Object -ExpandProperty Name",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            let text = String::from_utf8_lossy(&output.stdout);
            let printers: Vec<String> = text
                .lines()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if !printers.is_empty() {
                return printers;
            }
        }
    }
    vec![
        "XP-80C".to_string(),
        "POS-80".to_string(),
        "EPSON TM-T20".to_string(),
        "BIXOLON SRP-330".to_string(),
    ]
}

fn find_postgres_bin_dir(app_data_dir: Option<&PathBuf>) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            candidates.push(exe_dir.join("postgresql").join("bin"));
            candidates.push(exe_dir.join("resources").join("postgresql").join("bin"));
        }
    }
    if let Some(a_dir) = app_data_dir {
        candidates.push(a_dir.join("postgresql").join("bin"));
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        candidates.push(PathBuf::from(local).join("ArkaSystemServer").join("postgresql").join("bin"));
    }
    candidates.push(PathBuf::from(r"C:\Program Files\PostgreSQL\17\bin"));
    candidates.push(PathBuf::from(r"C:\Program Files\PostgreSQL\16\bin"));
    candidates.push(PathBuf::from(r"C:\Program Files\PostgreSQL\15\bin"));
    for cand in candidates {
        if cand.join("pg_ctl.exe").exists() || cand.join("pg_ctl").exists() {
            return Some(cand);
        }
    }
    None
}

fn ensure_windows_postgres_started(app_data_dir: &PathBuf) {
    #[cfg(all(target_os = "windows", not(feature = "client-mode")))]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let mut script_candidates: Vec<PathBuf> = Vec::new();
        if let Ok(exe_path) = std::env::current_exe() {
            if let Some(exe_dir) = exe_path.parent() {
                script_candidates.push(exe_dir.join("windows-installer").join("setup-postgres.ps1"));
                script_candidates.push(exe_dir.join("resources").join("windows-installer").join("setup-postgres.ps1"));
            }
        }
        for script in script_candidates {
            if script.exists() {
                let app_dir_str = script
                    .parent()
                    .and_then(|p| p.parent())
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_else(|| ".".to_string());
                let data_dir_str = app_data_dir.to_string_lossy().to_string();
                let _ = std::process::Command::new("powershell.exe")
                    .args([
                        "-NoProfile",
                        "-ExecutionPolicy",
                        "Bypass",
                        "-WindowStyle",
                        "Hidden",
                        "-File",
                        &script.to_string_lossy(),
                        "-AppDir",
                        &app_dir_str,
                        "-DataDir",
                        &data_dir_str,
                        "-Silent",
                    ])
                    .creation_flags(CREATE_NO_WINDOW)
                    .spawn();
                return;
            }
        }
    }
    let _ = app_data_dir;
}

fn try_pg_dump_sql(app_data_dir: Option<&PathBuf>) -> Option<String> {
    if let Some(bin_dir) = find_postgres_bin_dir(app_data_dir) {
        let pg_dump_exe = if bin_dir.join("pg_dump.exe").exists() {
            bin_dir.join("pg_dump.exe")
        } else {
            bin_dir.join("pg_dump")
        };
        if pg_dump_exe.exists() {
            let mut cmd = std::process::Command::new(&pg_dump_exe);
            cmd.args(["-h", "127.0.0.1", "-p", "5432", "-U", "postgres", "-d", "arka_pos", "--clean", "--if-exists"]);
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x08000000);
            }
            if let Ok(out) = cmd.output() {
                if out.status.success() && !out.stdout.is_empty() {
                    return Some(String::from_utf8_lossy(&out.stdout).to_string());
                }
            }
        }
    }
    None
}

fn build_portable_sql_snapshot(data: &Value, rev: u64) -> String {
    let orders_count = data.get("orders").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
    let vouchers_count = data.get("journalVouchers").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
    let users_count = data.get("appUsers").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
    let json_payload = serde_json::to_string(data).unwrap_or_else(|_| "{}".to_string());
    let mut out = String::new();
    out.push_str("-- ============================================================================\n");
    out.push_str("-- Arka POS Enterprise — PostgreSQL Portable SQL Backup (.sql)\n");
    out.push_str(&format!("-- Revision: {} | Orders: {} | Vouchers: {} | Users: {}\n", rev, orders_count, vouchers_count, users_count));
    out.push_str("-- ============================================================================\n");
    out.push_str("BEGIN;\nSET client_encoding = 'UTF8';\n");
    out.push_str("CREATE TABLE IF NOT EXISTS \"arka_snapshot_store\" (\"id\" integer PRIMARY KEY, \"rev\" bigint NOT NULL, \"payload\" jsonb NOT NULL, \"updated_at\" timestamptz DEFAULT now());\n");
    out.push_str(&format!(
        "INSERT INTO \"arka_snapshot_store\" (\"id\", \"rev\", \"payload\") VALUES (1, {}, $ARKA_JSON${}$ARKA_JSON$::jsonb) ON CONFLICT (\"id\") DO UPDATE SET \"rev\" = EXCLUDED.\"rev\", \"payload\" = EXCLUDED.\"payload\", \"updated_at\" = now();\n",
        rev, json_payload
    ));
    out.push_str("COMMIT;\n");
    out
}

fn save_auto_backup_file(data: &Value, reason: &str, app_data_dir: Option<&PathBuf>) {
    if !data.is_object() {
        return;
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let filename = format!("arka_pg_autobackup_{}_{}.sql", now, reason);
    let sql_content = try_pg_dump_sql(app_data_dir)
        .unwrap_or_else(|| build_portable_sql_snapshot(data, now));

    // 1. Documents folder on Windows / Linux
    let docs_dir = std::env::var_os("USERPROFILE")
        .map(|p| PathBuf::from(p).join("Documents").join("Arka_POS_Backups"))
        .or_else(|| {
            std::env::var_os("HOME").map(|p| PathBuf::from(p).join("Arka_POS_Backups"))
        });

    if let Some(ref d_dir) = docs_dir {
        let _ = fs::create_dir_all(d_dir);
        let _ = fs::write(d_dir.join(&filename), sql_content.as_bytes());
        let _ = fs::write(d_dir.join("latest_pg_backup.sql"), sql_content.as_bytes());
        if let Ok(entries) = fs::read_dir(d_dir) {
            let mut files: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.file_name()
                        .and_then(|n| n.to_str())
                        .map(|s| s.starts_with("arka_pg_autobackup_") && s.ends_with(".sql"))
                        .unwrap_or(false)
                })
                .collect();
            files.sort();
            if files.len() > 30 {
                for f in &files[..files.len() - 30] {
                    let _ = fs::remove_file(f);
                }
            }
        }
    }

    // 2. Local app data backups folder
    if let Some(a_dir) = app_data_dir {
        let backups_dir = a_dir.join("backups");
        let _ = fs::create_dir_all(&backups_dir);
        let _ = fs::write(backups_dir.join(&filename), sql_content.as_bytes());
        let _ = fs::write(backups_dir.join("latest_pg_backup.sql"), sql_content.as_bytes());
        if let Ok(entries) = fs::read_dir(&backups_dir) {
            let mut files: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.file_name()
                        .and_then(|n| n.to_str())
                        .map(|s| s.starts_with("arka_pg_autobackup_") && s.ends_with(".sql"))
                        .unwrap_or(false)
                })
                .collect();
            files.sort();
            if files.len() > 30 {
                for f in &files[..files.len() - 30] {
                    let _ = fs::remove_file(f);
                }
            }
        }
    }
}

fn send_json_response(stream: &mut TcpStream, status_code: u16, body: &Value) {
    let status_text = match status_code {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        404 => "Not Found",
        _ => "Internal Server Error",
    };
    let json_bytes = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    let header = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type, Authorization\r\nCache-Control: no-store, no-cache, must-revalidate\r\nConnection: close\r\n\r\n",
        status_code,
        status_text,
        json_bytes.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(&json_bytes);
    let _ = stream.flush();
}

fn send_empty_options_response(stream: &mut TcpStream) {
    let header = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type, Authorization\r\nAccess-Control-Max-Age: 86400\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.flush();
}

fn spawn_listener_on_port(port: u16, shared_state: Arc<Mutex<AppServerState>>) {
    {
        let mut guard = match shared_state.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        if guard.bound_ports.contains(&port) {
            return;
        }
        guard.bound_ports.insert(port);
    }

    thread::spawn(move || {
        let addr = format!("0.0.0.0:{}", port);
        if let Ok(listener) = TcpListener::bind(&addr) {
            for stream in listener.incoming().flatten() {
                let state_clone = Arc::clone(&shared_state);
                thread::spawn(move || {
                    handle_http_client(stream, state_clone);
                });
            }
        }
    });
}

fn handle_http_client(mut stream: TcpStream, shared_state: Arc<Mutex<AppServerState>>) {
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(15)));
    let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(15)));

    let mut buffer = Vec::with_capacity(8192);
    let mut temp = [0u8; 4096];
    let mut header_end_idx = None;
    let mut content_length = 0usize;

    loop {
        match stream.read(&mut temp) {
            Ok(0) => break,
            Ok(n) => {
                buffer.extend_from_slice(&temp[..n]);
                if header_end_idx.is_none() {
                    if let Some(pos) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end_idx = Some(pos + 4);
                        let header_str = String::from_utf8_lossy(&buffer[..pos]);
                        for line in header_str.lines() {
                            if line.to_ascii_lowercase().starts_with("content-length:") {
                                if let Some(val) = line.split(':').nth(1) {
                                    content_length = val.trim().parse::<usize>().unwrap_or(0);
                                }
                            }
                        }
                    }
                }
                if let Some(h_end) = header_end_idx {
                    if buffer.len() >= h_end + content_length {
                        break;
                    }
                }
                if buffer.len() > 50 * 1024 * 1024 {
                    break;
                }
            }
            Err(_) => break,
        }
    }

    let Some(h_end) = header_end_idx else {
        return;
    };

    let header_str = String::from_utf8_lossy(&buffer[..h_end]);
    let first_line = header_str.lines().next().unwrap_or("");
    let mut parts = first_line.split_whitespace();
    let method = parts.next().unwrap_or("GET").to_uppercase();
    let raw_path = parts.next().unwrap_or("/");
    let path = raw_path.split('?').next().unwrap_or("/");

    if method == "OPTIONS" {
        send_empty_options_response(&mut stream);
        return;
    }

    let body_bytes = if buffer.len() >= h_end {
        &buffer[h_end..std::cmp::min(buffer.len(), h_end + content_length)]
    } else {
        &[]
    };

    match (method.as_str(), path) {
        ("GET", "/api/db/version") => {
            let guard = match shared_state.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            let rev = guard
                .db_state
                .get("rev")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let updated_at = guard
                .db_state
                .get("updatedAt")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let has_data = guard
                .db_state
                .get("data")
                .and_then(|v| v.as_object())
                .map(|o| !o.is_empty())
                .unwrap_or(false);
            let port = guard.active_port;
            drop(guard);

            send_json_response(
                &mut stream,
                200,
                &json!({
                    "ok": true,
                    "rev": rev,
                    "updatedAt": updated_at,
                    "hasData": has_data,
                    "serverTimeMs": now_ms(),
                    "port": port
                }),
            );
        }
        ("GET", "/api/db/state") => {
            let guard = match shared_state.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            let mut resp = guard.db_state.clone();
            if let Some(obj) = resp.as_object_mut() {
                obj.insert("ok".to_string(), json!(true));
                obj.insert("serverTimeMs".to_string(), json!(now_ms()));
            }
            drop(guard);
            send_json_response(&mut stream, 200, &resp);
        }
        ("POST", "/api/db/sync") => {
            let parsed: Value = serde_json::from_slice(body_bytes).unwrap_or_else(|_| json!({}));
            if let Some(incoming_data) = parsed.get("data") {
                let force_overwrite = parsed
                    .get("forceOverwrite")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);

                let mut guard = match shared_state.lock() {
                    Ok(g) => g,
                    Err(p) => p.into_inner(),
                };
                let current_rev = guard
                    .db_state
                    .get("rev")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let current_data = guard
                    .db_state
                    .get("data")
                    .cloned()
                    .unwrap_or_else(|| json!({}));

                let new_data = if force_overwrite {
                    incoming_data.clone()
                } else {
                    merge_database_objects(&current_data, incoming_data)
                };

                let next_rev = current_rev + 1;
                let new_state = json!({
                    "ok": true,
                    "rev": next_rev,
                    "updatedAt": format!("{}", now_ms()),
                    "data": new_data
                });
                guard.db_state = new_state.clone();
                let _ = fs::create_dir_all(&guard.data_dir);
                if let Ok(bytes) = serde_json::to_vec(&guard.db_state) {
                    let _ = fs::write(&guard.db_file, bytes);
                }
                drop(guard);

                send_json_response(
                    &mut stream,
                    200,
                    &json!({
                        "ok": true,
                        "rev": next_rev,
                        "merged": !force_overwrite,
                        "data": new_data,
                        "state": new_state,
                        "serverTimeMs": now_ms()
                    }),
                );
            } else {
                send_json_response(
                    &mut stream,
                    400,
                    &json!({ "ok": false, "error": "Invalid sync payload" }),
                );
            }
        }
        ("POST", "/api/db/raw-reset") => {
            let parsed: Value = serde_json::from_slice(body_bytes).unwrap_or_else(|_| json!({}));
            let mut guard = match shared_state.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            let current_rev = guard
                .db_state
                .get("rev")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let next_rev = current_rev + 1000;
            let mut new_data = parsed
                .get("data")
                .cloned()
                .unwrap_or_else(|| json!({ "settings": [{ "id": 1, "isRawInitialized": true, "_updatedAtMs": now_ms() }] }));
            if let Some(obj) = new_data.as_object_mut() {
                obj.remove("deletedRecords");
                obj.insert("deletedRecordsV3".to_string(), json!({}));
            }
            let new_state = json!({
                "ok": true,
                "rev": next_rev,
                "updatedAt": format!("{}", now_ms()),
                "data": new_data
            });
            guard.db_state = new_state.clone();
            let _ = fs::create_dir_all(&guard.data_dir);
            if let Ok(bytes) = serde_json::to_vec(&guard.db_state) {
                let _ = fs::write(&guard.db_file, bytes);
            }
            drop(guard);

            send_json_response(
                &mut stream,
                200,
                &json!({
                    "ok": true,
                    "rev": next_rev,
                    "state": new_state,
                    "serverTimeMs": now_ms()
                }),
            );
        }
        ("POST", "/api/sync-backup") => {
            let parsed: Value = serde_json::from_slice(body_bytes).unwrap_or_else(|_| json!({}));
            let overwrite_central = parsed
                .get("overwriteCentral")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let mut guard = match shared_state.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            let current_rev = guard
                .db_state
                .get("rev")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let mut next_rev = current_rev;

            if let Some(backup_str) = parsed.get("backupJson").and_then(|v| v.as_str()) {
                let _ = fs::create_dir_all(&guard.data_dir);
                let latest_backup_path = guard.data_dir.join("latest_db_backup.json");
                let _ = fs::write(&latest_backup_path, backup_str.as_bytes());

                if overwrite_central {
                    if let Ok(mut parsed_backup) = serde_json::from_str::<Value>(backup_str) {
                        let ts = now_ms();
                        if let Some(obj) = parsed_backup.as_object_mut() {
                            obj.remove("deletedRecords");
                            obj.insert("deletedRecordsV3".to_string(), json!({}));
                            for &t in TABLES {
                                if let Some(arr) = obj.get_mut(t).and_then(|v| v.as_array_mut()) {
                                    for rec in arr {
                                        if let Some(r_obj) = rec.as_object_mut() {
                                            r_obj.insert("_updatedAtMs".to_string(), json!(ts));
                                        }
                                    }
                                }
                            }
                        }
                        next_rev = current_rev + 1000;
                        let new_state = json!({
                            "ok": true,
                            "rev": next_rev,
                            "updatedAt": format!("{}", ts),
                            "data": parsed_backup
                        });
                        guard.db_state = new_state;
                        if let Ok(bytes) = serde_json::to_vec(&guard.db_state) {
                            let _ = fs::write(&guard.db_file, bytes);
                        }
                    }
                }
            }
            drop(guard);

            send_json_response(
                &mut stream,
                200,
                &json!({
                    "ok": true,
                    "rev": next_rev,
                    "serverTimeMs": now_ms()
                }),
            );
        }
        ("POST", "/api/db/backup-on-close") => {
            let parsed: Value = serde_json::from_slice(body_bytes).unwrap_or_else(|_| json!({}));
            let reason = parsed
                .get("reason")
                .and_then(|v| v.as_str())
                .unwrap_or("client_close");

            let guard = match shared_state.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            let backup_data = if let Some(d) = parsed.get("data") {
                if d.is_object() {
                    d.clone()
                } else {
                    guard.db_state.get("data").cloned().unwrap_or_else(|| json!({}))
                }
            } else {
                guard.db_state.get("data").cloned().unwrap_or_else(|| json!({}))
            };
            let d_dir = guard.data_dir.clone();
            drop(guard);

            save_auto_backup_file(&backup_data, reason, Some(&d_dir));

            send_json_response(
                &mut stream,
                200,
                &json!({
                    "ok": true,
                    "saved": true,
                    "serverTimeMs": now_ms()
                }),
            );
        }
        ("GET", "/api/network/info") => {
            let guard = match shared_state.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            let port = guard.active_port;
            let custom_domain = guard.custom_domain.clone();
            let rev = guard
                .db_state
                .get("rev")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            drop(guard);

            let ips = detect_local_ips();
            let primary_url = if let Some(first_ip) = ips.first() {
                format!("http://{}:{}", first_ip, port)
            } else {
                format!("http://localhost:{}", port)
            };
            let domain_url = if !custom_domain.is_empty() {
                if custom_domain.starts_with("http") {
                    Some(custom_domain.clone())
                } else {
                    Some(format!("https://{}", custom_domain))
                }
            } else {
                None
            };

            send_json_response(
                &mut stream,
                200,
                &json!({
                    "ok": true,
                    "hostname": get_hostname(),
                    "platform": "win32",
                    "isLinuxServer": false,
                    "port": port,
                    "customDomain": custom_domain,
                    "domainUrl": domain_url,
                    "localIps": ips,
                    "primaryUrl": primary_url,
                    "isServerRunning": true,
                    "rev": rev,
                    "serverTimeMs": now_ms()
                }),
            );
        }
        ("POST", "/api/network/set-port") => {
            let parsed: Value = serde_json::from_slice(body_bytes).unwrap_or_else(|_| json!({}));
            let new_port = parsed
                .get("port")
                .and_then(|v| {
                    v.as_u64()
                        .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
                })
                .unwrap_or(0) as u16;

            if new_port >= 1024 {
                {
                    let mut guard = match shared_state.lock() {
                        Ok(g) => g,
                        Err(p) => p.into_inner(),
                    };
                    guard.active_port = new_port;
                    let _ = fs::create_dir_all(&guard.data_dir);
                    let _ = fs::write(&guard.port_file, new_port.to_string());
                }
                spawn_listener_on_port(new_port, Arc::clone(&shared_state));
                send_json_response(
                    &mut stream,
                    200,
                    &json!({
                        "ok": true,
                        "port": new_port,
                        "message": "پورت سرور مرکزی ویندوز با موفقیت تغییر یافت و هم‌اکنون فعال است."
                    }),
                );
            } else {
                send_json_response(
                    &mut stream,
                    400,
                    &json!({
                        "ok": false,
                        "error": "شماره پورت باید بین ۱۰۲۴ تا ۶۵۵۳۵ باشد."
                    }),
                );
            }
        }
        ("POST", "/api/network/set-domain") => {
            let parsed: Value = serde_json::from_slice(body_bytes).unwrap_or_else(|_| json!({}));
            let domain = parsed
                .get("domain")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .trim_end_matches('/')
                .to_string();

            let mut guard = match shared_state.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            guard.custom_domain = domain.clone();
            let _ = fs::create_dir_all(&guard.data_dir);
            let _ = fs::write(&guard.domain_file, &domain);
            drop(guard);

            send_json_response(
                &mut stream,
                200,
                &json!({
                    "ok": true,
                    "customDomain": domain
                }),
            );
        }
        ("GET", "/api/printers/list") => {
            let printers = list_windows_printers();
            send_json_response(&mut stream, 200, &json!({ "ok": true, "printers": printers }));
        }
        ("GET", "/api/auth/bootstrap") => {
            let guard = match shared_state.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            let data = guard.db_state.get("data").cloned().unwrap_or_else(|| json!({}));
            drop(guard);
            let s_obj = data.get("settings").and_then(|v| v.as_array()).and_then(|a| a.first());
            let restaurant_name = s_obj.and_then(|o| o.get("restaurantName")).and_then(|v| v.as_str()).unwrap_or("رستوران و سلف سرویس آرکا");
            let req_login = s_obj.and_then(|o| o.get("requireLoginOnStart")).and_then(|v| v.as_bool()).unwrap_or(true);
            let users_list: Vec<Value> = data
                .get("appUsers")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter(|u| u.get("isActive").and_then(|v| v.as_bool()).unwrap_or(true))
                        .map(|u| {
                            json!({
                                "id": u.get("id").and_then(|v| v.as_i64()).unwrap_or(1),
                                "username": u.get("username").and_then(|v| v.as_str()).unwrap_or(""),
                                "fullName": u.get("fullName").and_then(|v| v.as_str()).unwrap_or(""),
                                "roleLabel": u.get("roleLabel").and_then(|v| v.as_str()).unwrap_or(""),
                                "isAdmin": u.get("isAdmin").and_then(|v| v.as_bool()).unwrap_or(false),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            let req_login = !users_list.is_empty()
                || s_obj
                    .and_then(|o| o.get("requireLoginOnStart"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
            send_json_response(
                &mut stream,
                200,
                &json!({
                    "ok": true,
                    "restaurantName": restaurant_name,
                    "requireLoginOnStart": req_login,
                    "users": users_list,
                }),
            );
        }
        ("POST", "/api/auth/terminal-session") => {
            let guard = match shared_state.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            let data = guard.db_state.get("data").cloned().unwrap_or_else(|| json!({}));
            drop(guard);
            let users_arr: Vec<Value> = data
                .get("appUsers")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter(|u| u.get("isActive").and_then(|v| v.as_bool()).unwrap_or(true))
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();
            if !users_arr.is_empty() {
                send_json_response(
                    &mut stream,
                    401,
                    &json!({
                        "ok": false,
                        "requirePin": true,
                        "error": "ورود با نام کاربری و رمز عبور الزامی است."
                    }),
                );
            } else {
                let bootstrap_user = json!({
                    "id": 0,
                    "username": "admin",
                    "fullName": "مدیر کل سیستم",
                    "roleLabel": "مدیر کل",
                    "isAdmin": true,
                    "permissions": []
                });
                send_json_response(
                    &mut stream,
                    200,
                    &json!({
                        "ok": true,
                        "token": format!("arka-local-{}", now_ms()),
                        "user": bootstrap_user,
                    }),
                );
            }
        }
        ("POST", "/api/auth/pin-login") => {
            let norm_pin = |raw: &str| -> String {
                raw.chars()
                    .filter_map(|ch| match ch {
                        '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}' => None,
                        '۰'..='۹' => char::from_u32('0' as u32 + (ch as u32 - '۰' as u32)),
                        '٠'..='٩' => char::from_u32('0' as u32 + (ch as u32 - '٠' as u32)),
                        '０'..='９' => char::from_u32('0' as u32 + (ch as u32 - '０' as u32)),
                        _ => Some(ch),
                    })
                    .collect::<String>()
                    .trim()
                    .to_string()
            };
            let parsed: Value = serde_json::from_slice(body_bytes).unwrap_or_else(|_| json!({}));
            let entered_pin = norm_pin(parsed.get("pin").and_then(|v| v.as_str()).unwrap_or(""));
            let username = parsed.get("username").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase();
            let target_id = parsed.get("userId").and_then(|v| v.as_i64());
            let guard = match shared_state.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            let data = guard.db_state.get("data").cloned().unwrap_or_else(|| json!({}));
            drop(guard);
            let users_arr: Vec<Value> = data
                .get("appUsers")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter(|u| u.get("isActive").and_then(|v| v.as_bool()).unwrap_or(true))
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();
            let target = if !username.is_empty() {
                users_arr
                    .iter()
                    .find(|u| u.get("username").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase() == username)
                    .cloned()
            } else {
                target_id
                    .and_then(|tid| users_arr.iter().find(|u| u.get("id").and_then(|v| v.as_i64()) == Some(tid)).cloned())
            };
            let matched = target.filter(|u| {
                if entered_pin.is_empty() {
                    return false;
                }
                let u_pin = norm_pin(u.get("pin").and_then(|v| v.as_str()).unwrap_or(""));
                if !u_pin.is_empty() {
                    u_pin == entered_pin
                } else {
                    let is_admin = u.get("isAdmin").and_then(|v| v.as_bool()).unwrap_or(false);
                    let u_name = u.get("username").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase();
                    is_admin && u_name == "admin" && entered_pin == "1234"
                }
            });
            if let Some(u) = matched {
                send_json_response(
                    &mut stream,
                    200,
                    &json!({
                        "ok": true,
                        "token": format!("arka-pin-{}", now_ms()),
                        "user": u,
                    }),
                );
            } else {
                send_json_response(
                    &mut stream,
                    401,
                    &json!({
                        "ok": false,
                        "error": "نام کاربری یا رمز عبور / کد پین وارد شده صحیح نیست."
                    }),
                );
            }
        }
        ("GET", "/api/db/export") => {
            let guard = match shared_state.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            let data = guard.db_state.get("data").cloned().unwrap_or_else(|| json!({}));
            let rev = guard.db_state.get("rev").and_then(|v| v.as_u64()).unwrap_or(1);
            drop(guard);
            send_json_response(
                &mut stream,
                200,
                &json!({ "ok": true, "rev": rev, "data": data, "serverTimeMs": now_ms() }),
            );
        }
        ("GET", "/api/db/export-sql") => {
            let guard = match shared_state.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            let data = guard.db_state.get("data").cloned().unwrap_or_else(|| json!({}));
            let rev = guard.db_state.get("rev").and_then(|v| v.as_u64()).unwrap_or(1);
            let data_dir = guard.data_dir.clone();
            drop(guard);

            let sql_str = try_pg_dump_sql(Some(&data_dir))
                .unwrap_or_else(|| build_portable_sql_snapshot(&data, rev));
            let counts = json!({
                "orders": data.get("orders").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
                "journalVouchers": data.get("journalVouchers").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
                "inventoryTransactions": data.get("inventoryTransactions").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
                "cashClosures": data.get("cashClosures").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
                "menuItems": data.get("menuItems").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
                "bankAccounts": data.get("bankAccounts").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
                "rawMaterials": data.get("rawMaterials").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
                "appUsers": data.get("appUsers").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
                "persons": data.get("persons").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
                "customers": data.get("customers").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
            });
            send_json_response(
                &mut stream,
                200,
                &json!({
                    "ok": true,
                    "engine": "postgresql",
                    "rev": rev,
                    "counts": counts,
                    "sql": sql_str,
                    "serverTimeMs": now_ms(),
                }),
            );
        }
        ("GET", "/api/license/status") | ("POST", "/api/license/activate") => {
            send_json_response(
                &mut stream,
                200,
                &json!({
                    "activated": true,
                    "machineId": "ARKA-ENT-OPEN",
                    "customerName": "نسخه کامل سازمانی (بدون قفل)",
                    "activatedAt": "2025-01-01T00:00:00.000Z"
                }),
            );
        }
        _ => {
            send_json_response(
                &mut stream,
                200,
                &json!({
                    "ok": true,
                    "service": "Arka POS Embedded Windows Central Server (PostgreSQL)",
                    "serverTimeMs": now_ms()
                }),
            );
        }
    }
}

fn start_embedded_central_server(app_dir: PathBuf) -> Arc<Mutex<AppServerState>> {
    let data_dir = app_dir.join("data");
    let _ = fs::create_dir_all(&data_dir);
    let db_file = data_dir.join("central_db.json");
    let port_file = data_dir.join("server_port.conf");
    let domain_file = data_dir.join("server_domain.conf");

    let active_port: u16 = fs::read_to_string(&port_file)
        .ok()
        .and_then(|s| s.trim().parse::<u16>().ok())
        .filter(|&p| p >= 1024)
        .unwrap_or(4040);

    let custom_domain = fs::read_to_string(&domain_file)
        .ok()
        .map(|s| s.trim().to_string())
        .unwrap_or_default();

    let db_state: Value = fs::read_to_string(&db_file)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| {
            json!({
                "rev": 0,
                "updatedAt": format!("{}", now_ms()),
                "data": {}
            })
        });

    let shared_state = Arc::new(Mutex::new(AppServerState {
        data_dir,
        db_file,
        port_file,
        domain_file,
        active_port,
        custom_domain,
        bound_ports: HashSet::new(),
        db_state,
    }));

    // Always bind active configured port (e.g. custom port or 4040)
    spawn_listener_on_port(active_port, Arc::clone(&shared_state));

    // If user configured a custom port != 4040, also listen on 4040 for local WebView2 discovery
    if active_port != 4040 {
        spawn_listener_on_port(4040, Arc::clone(&shared_state));
    }

    shared_state
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 1. Force WebView2 to disable stale HTTP/disk cache, allow LAN network sync and enable direct kiosk thermal printing
    std::env::set_var(
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        "--kiosk-printing --disable-print-preview --disable-http-cache --disable-cache --disk-cache-size=1 --disable-web-security --allow-running-insecure-content",
    );

    let app_dir = std::env::var_os("LOCALAPPDATA")
        .map(|p| PathBuf::from(p).join("com.arkasystem.pos.enterprise.v2"))
        .unwrap_or_else(|| PathBuf::from("./arka_data"));

    // 2. Auto-purge stale WebView2 cache on Windows if app version changed or upgraded
    {
        let ver_file = app_dir.join("installed_version.txt");
        let current_ver = "2.1.0";

        let need_purge = match std::fs::read_to_string(&ver_file) {
            Ok(v) => v.trim() != current_ver,
            Err(_) => true,
        };

        if need_purge {
            let eb_cache = app_dir.join("EBWebView").join("Default").join("Cache");
            let _ = std::fs::remove_dir_all(eb_cache);

            let eb_code_cache = app_dir.join("EBWebView").join("Default").join("Code Cache");
            let _ = std::fs::remove_dir_all(eb_code_cache);

            let eb_sw = app_dir.join("EBWebView").join("Default").join("Service Worker");
            let _ = std::fs::remove_dir_all(eb_sw);

            let _ = std::fs::create_dir_all(&app_dir);
            let _ = std::fs::write(&ver_file, current_ver);
        }
    }

    // 3. Server mode starts embedded PostgreSQL + HTTP LAN Sync Server; Client mode keeps lightweight footprint
    #[cfg(not(feature = "client-mode"))]
    {
        ensure_windows_postgres_started(&app_dir);
        let shared_state = start_embedded_central_server(app_dir);
        let state_for_close = Arc::clone(&shared_state);

        tauri::Builder::default()
            .on_page_load(|webview, _payload| {
                let _ = webview.eval("window.__ARKA_DESKTOP_MODE__ = 'server'; try { localStorage.setItem('arka_node_role', 'server'); } catch(e) {}");
            })
            .on_window_event(move |_window, event| {
                if let tauri::WindowEvent::CloseRequested { .. } = event {
                    let guard = match state_for_close.lock() {
                        Ok(g) => g,
                        Err(p) => p.into_inner(),
                    };
                    let db_data = guard.db_state.get("data").cloned().unwrap_or_else(|| json!({}));
                    let data_dir = guard.data_dir.clone();
                    drop(guard);
                    save_auto_backup_file(&db_data, "windows_app_close", Some(&data_dir));
                }
            })
            .run(tauri::generate_context!())
            .expect("error while running tauri application");
    }

    #[cfg(feature = "client-mode")]
    {
        let _ = app_dir;
        tauri::Builder::default()
            .on_page_load(|webview, _payload| {
                let _ = webview.eval("window.__ARKA_DESKTOP_MODE__ = 'client'; try { localStorage.setItem('arka_node_role', 'client'); } catch(e) {}");
            })
            .run(tauri::generate_context!())
            .expect("error while running tauri client application");
    }
}
