//! CLDB-160: `GET /api/v1/human/events/recent` on MySQL tenants must query events
//! in descending order (`WHERE seq>? AND seq<=? ORDER BY seq DESC LIMIT ?`) instead
//! of fetching ascending from `after=0` and reversing the oldest page.
//!
//! Offline zero-DYLD proof (no live MySQL server and no `control_fs` dependency):
//! verifies the caller routing in `recent.rs` / `human_sources/recent.rs`, and extracts
//! and executes the exact SQL queries constructed in `src/mysql_storage/audit.rs`
//! against an in-memory `ai_guard_audit_event` table.

fn extract_mysql_owned_events_sqls(src: &str) -> Vec<String> {
    let start = src
        .rfind("Mutation::OwnedHumanEvents {")
        .expect("Mutation::OwnedHumanEvents arm");
    let end = src[start..]
        .find("Mutation::OwnedHumanConfigurationFacts")
        .map(|off| start + off)
        .expect("end of OwnedHumanEvents arm");
    let arm = &src[start..end];
    let mut queries = Vec::new();
    let mut rest = arm;
    while let Some(pos) = rest.find("\"SELECT seq,event_id,received_at,prev_hash,hash,payload") {
        let tail = &rest[pos + 1..];
        let mut sql = String::new();
        let mut chars = tail.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch == '\\' {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                    while matches!(chars.peek(), Some(' ' | '\t')) {
                        chars.next();
                    }
                    continue;
                }
                if let Some(esc) = chars.next() {
                    sql.push(esc);
                }
            } else if ch == '"' {
                break;
            } else {
                sql.push(ch);
            }
        }
        queries.push(sql);
        rest = &rest[pos + 10..];
    }
    queries
}

fn seed_table(seqs: &[i64]) -> rusqlite::Connection {
    let mem = rusqlite::Connection::open_in_memory().unwrap();
    mem.execute_batch(
        "CREATE TABLE ai_guard_audit_event(
            seq INTEGER PRIMARY KEY,
            event_id TEXT NOT NULL,
            received_at TEXT NOT NULL,
            prev_hash TEXT NOT NULL,
            hash TEXT NOT NULL,
            payload TEXT NOT NULL
        );",
    )
    .unwrap();
    for &seq in seqs {
        mem.execute(
            "INSERT INTO ai_guard_audit_event VALUES(?1,?2,'2026-01-01T00:00:00Z','p','h','{}')",
            rusqlite::params![seq, format!("ev-{seq:02}")],
        )
        .unwrap();
    }
    mem
}

fn run_desc_pages(
    mem: &rusqlite::Connection,
    desc_sql: &str,
    mut upper: i64,
    limit: i64,
) -> Vec<Vec<i64>> {
    let lo_first = desc_sql.find("seq>?").unwrap_or(usize::MAX)
        < desc_sql.find("seq<=?").unwrap_or(usize::MAX);
    let mut pages = Vec::new();
    for _ in 0..16 {
        if upper <= 0 {
            break;
        }
        let mut stmt = mem.prepare(desc_sql).unwrap();
        let (p1, p2) = if lo_first {
            (0i64, upper)
        } else {
            (upper, 0i64)
        };
        let seqs: Vec<i64> = stmt
            .query_map(rusqlite::params![p1, p2, limit], |r| r.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        if seqs.is_empty() {
            break;
        }
        let oldest = *seqs.last().unwrap();
        pages.push(seqs);
        upper = oldest.saturating_sub(1);
    }
    pages
}

#[test]
fn cldb_160_recent_route_and_mysql_query_paginate_newest_first() {
    // 1. Caller check: `src/api/human/recent.rs` must route non-SQLite tenants
    //    through `owned.recent_mysql(..., cursor.upper_event, ...)` instead of
    //    ascending `events_tenant(..., 0, ...)` + `page.items.reverse()`.
    let recent_src = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/api/human/recent.rs"
    ))
    .unwrap();
    let fn_start = recent_src.find("fn recent_sync(").expect("recent_sync");
    let fn_end = recent_src[fn_start..]
        .find("#[cfg(test)]")
        .map(|o| fn_start + o)
        .unwrap_or(recent_src.len());
    let recent_fn = &recent_src[fn_start..fn_end];
    assert!(
        !recent_fn.contains("events_tenant") && !recent_fn.contains("items.reverse()"),
        "CLDB-160: recent_sync route encore les tenants MySQL vers events_tenant(after=0) + reverse()"
    );
    let call_start = recent_fn
        .find("owned.recent_mysql(")
        .expect("CLDB-160: recent_sync doit appeler owned.recent_mysql");
    let call_end = recent_fn[call_start..]
        .find(")?")
        .map(|o| call_start + o)
        .expect("fin d'appel owned.recent_mysql");
    assert!(
        recent_fn[call_start..call_end].contains("cursor.upper_event"),
        "CLDB-160: owned.recent_mysql doit propager cursor.upper_event pour paginer vers les pages plus anciennes"
    );

    let sources_recent_src = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/api/human_sources/recent.rs"
    ))
    .unwrap();
    assert!(
        sources_recent_src.contains("recent_mysql")
            && sources_recent_src.contains("limit, true, redactor"),
        "CLDB-160: human_sources/recent.rs doit appeler owned_human_events avec descending=true"
    );

    // 2. Constructed MySQL SQL query check: extract the descending SQL from
    //    `Mutation::OwnedHumanEvents` and execute it on a 12-row `ai_guard_audit_event` table.
    let mysql_src = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/mysql_storage/audit.rs"
    ))
    .unwrap();
    let arm_start = mysql_src
        .rfind("Mutation::OwnedHumanEvents {")
        .expect("OwnedHumanEvents arm");
    let arm_end = mysql_src[arm_start..]
        .find("Mutation::OwnedHumanConfigurationFacts")
        .map(|o| arm_start + o)
        .expect("OwnedHumanEvents end");
    let arm = &mysql_src[arm_start..arm_end];
    assert!(
        arm.contains("hi = stored.seq - 1;"),
        "CLDB-160: la boucle descendante MySQL doit décrémenter hi = stored.seq - 1 pour éviter une boucle infinie"
    );
    let sqls = extract_mysql_owned_events_sqls(&mysql_src);
    let desc_sql = sqls
        .iter()
        .find(|q| q.contains("ORDER BY seq DESC"))
        .unwrap_or_else(|| {
            panic!(
                "CLDB-160: Mutation::OwnedHumanEvents ne construit aucune requete descendante ORDER BY seq DESC (requetes trouvees: {sqls:?})"
            )
        });

    let mem = seed_table(&(1..=12i64).collect::<Vec<_>>());
    let mysql_pages = run_desc_pages(&mem, desc_sql, 12, 5);
    assert_eq!(
        mysql_pages,
        vec![vec![12, 11, 10, 9, 8], vec![7, 6, 5, 4, 3], vec![2, 1]],
        "CLDB-160: la requete MySQL descendante ne pagine pas du plus recent au plus ancien sans trou ni doublon"
    );
}

#[test]
fn cldb_160_mysql_descending_edge_cases_and_ascending_witness() {
    let mysql_src = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/mysql_storage/audit.rs"
    ))
    .unwrap();
    let sqls = extract_mysql_owned_events_sqls(&mysql_src);
    let desc_sql = sqls
        .iter()
        .find(|q| q.contains("ORDER BY seq DESC"))
        .expect("CLDB-160: requete descendante absente");
    let asc_sql = sqls
        .iter()
        .find(|q| q.contains("ORDER BY seq ASC") && !q.contains("event_id=?"))
        .expect("CLDB-160: la requete ascendante existante doit etre preservee");

    // Edge cases: empty upper=0, single row upper=1, sparse gapped seqs.
    let sparse = seed_table(&[1, 3, 7, 12, 20]);
    assert!(run_desc_pages(&sparse, desc_sql, 0, 2).is_empty());
    assert_eq!(run_desc_pages(&sparse, desc_sql, 1, 2), vec![vec![1]]);
    assert_eq!(
        run_desc_pages(&sparse, desc_sql, 20, 2),
        vec![vec![20, 12], vec![7, 3], vec![1]]
    );

    // Non-regression witness: ascending SQL still paginates oldest-first and events_tenant keeps descending=false.
    let sources_src = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/api/human_sources.rs"
    ))
    .unwrap();
    assert!(
        sources_src.contains("after, upper, limit, false, redactor"),
        "CLDB-160: events_tenant doit conserver descending=false"
    );
    let full = seed_table(&(1..=12i64).collect::<Vec<_>>());
    let mut after = 0i64;
    let mut asc_pages = Vec::new();
    for _ in 0..8 {
        let mut stmt = full.prepare(asc_sql).unwrap();
        let seqs: Vec<i64> = stmt
            .query_map(rusqlite::params![after, 12i64, 5i64], |r| r.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        if seqs.is_empty() {
            break;
        }
        after = *seqs.last().unwrap();
        asc_pages.push(seqs);
    }
    assert_eq!(
        asc_pages,
        vec![vec![1, 2, 3, 4, 5], vec![6, 7, 8, 9, 10], vec![11, 12]]
    );
}
