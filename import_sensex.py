"""Validate daily SENSEX CSVs and write date-partitioned Parquet."""

import argparse
import csv
from datetime import date, datetime
import hashlib
import json
from pathlib import Path
import re
import sys
from uuid import uuid4

import duckdb


HEADER = "Ticker,Date,Time,Open,High,Low,Close,Volume,Open Interest".split(",")
FILENAME = re.compile(r"(BSE_INDICES|BFO_CONTRACT)_(\d{8})\.csv", re.I)
CONTRACT = r"^SENSEX([0-9]{2}[A-Z]{3}[0-9]{2})(?:([0-9]+)(CE|PE)|(FUT))\.BFO$"


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def inventory(roots, selected_date):
    files = {}
    for root in roots:
        if not root.is_dir():
            raise ValueError(f"Input directory is unavailable: {root}")
        for path in sorted(root.rglob("*.csv")):
            match = FILENAME.fullmatch(path.name)
            if match is None:
                continue
            day = datetime.strptime(match[2], "%d%m%Y").date()
            if selected_date and day != selected_date:
                continue
            kind = "spot" if match[1].upper() == "BSE_INDICES" else "options"
            paths = files.setdefault((day, kind), [])
            if path.resolve() not in paths:
                paths.append(path.resolve())
    if not files:
        raise ValueError("No matching daily CSVs found")
    return files


def write_json(path, data):
    temp = path.with_name(f".{path.name}.{uuid4().hex}.tmp")
    try:
        temp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def write_parquet(db, query, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f".{path.name}.{uuid4().hex}.tmp")
    try:
        db.execute(f"COPY ({query}) TO ? (FORMAT PARQUET, COMPRESSION ZSTD)", [str(temp)])
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def import_file(db, day, kind, paths, output):
    source = paths[0]
    fingerprint = digest(source)
    for duplicate in paths[1:]:
        if digest(duplicate) != fingerprint:
            raise ValueError(f"Conflicting copies: {source} and {duplicate}")
    partition = output / kind / f"date={day}"
    partition.mkdir(parents=True, exist_ok=True)
    parquet = partition / "candles.parquet"
    futures = output / "futures" / f"date={day}" / "candles.parquet"
    rejects = output / "rejected" / kind / f"date={day}" / "rows.parquet"
    receipt = partition / "import.json"
    record = dict(date=str(day), dataset=kind, source=str(source),
                  duplicate_files=[str(path) for path in paths[1:]],
                  sha256=fingerprint, version=4)
    if receipt.exists() and parquet.exists():
        old = json.loads(receipt.read_text(encoding="utf-8"))
        if (old["sha256"] == fingerprint and old["version"] == record["version"]
                and (kind == "spot" or futures.exists())
                and (old["rejected_rows"] == 0 or rejects.exists())):
            old.pop("excluded_futures_rows", None)
            return {"futures_rows": 0} | old | record | {"status": "reused"}

    with source.open(encoding="utf-8-sig", newline="") as stream:
        if next(csv.reader(stream), None) != HEADER:
            raise ValueError(f"Unexpected CSV header: {source}")

    db.execute("""
        CREATE OR REPLACE TEMP TABLE classified AS
        WITH raw AS (
            SELECT *, row_number() OVER () + 1 AS csv_record
            FROM read_csv(?, header=true, delim=',', all_varchar=true,
                          parallel=false, strict_mode=true)
        ), parsed AS (
            SELECT *, upper(trim(Ticker)) AS symbol,
                try_strptime(Date || ' ' || Time, '%d/%m/%Y %H:%M:%S') AS ts,
                try_strptime(regexp_extract(upper(trim(Ticker)), ?, 1), '%d%b%y')::DATE AS expiry,
                try_cast(regexp_extract(upper(trim(Ticker)), ?, 2) AS BIGINT) AS strike,
                nullif(regexp_extract(upper(trim(Ticker)), ?, 3), '') AS option_type,
                coalesce(regexp_extract(upper(trim(Ticker)), ?, 4) = 'FUT', false) AS is_future,
                try_cast(Open AS DOUBLE) AS o, try_cast(High AS DOUBLE) AS h,
                try_cast(Low AS DOUBLE) AS l, try_cast(Close AS DOUBLE) AS c,
                CASE WHEN regexp_full_match(Volume, '[0-9]+')
                     THEN try_cast(Volume AS BIGINT) END AS v,
                CASE WHEN regexp_full_match("Open Interest", '[0-9]+')
                     THEN try_cast("Open Interest" AS BIGINT) END AS oi
            FROM raw
        )
        SELECT *, CASE
            WHEN ts IS NULL OR ts::DATE <> ? THEN 'invalid_timestamp_or_file_date'
            WHEN ? = 'spot' AND symbol IS DISTINCT FROM 'SENSEX.BSE_IDX' THEN 'unexpected_spot_ticker'
            WHEN ? = 'options' AND (expiry IS NULL OR expiry < ts::DATE
                OR (NOT is_future AND (strike IS NULL OR strike <= 0))) THEN 'invalid_contract'
            WHEN NOT coalesce(isfinite(o) AND isfinite(h) AND isfinite(l) AND isfinite(c)
                AND l >= 0 AND l <= least(o, c) AND h >= greatest(o, c), false)
                THEN 'invalid_ohlc'
            WHEN v IS NULL OR oi IS NULL THEN 'invalid_volume_or_open_interest'
        END AS reason FROM parsed
    """, [str(source), CONTRACT, CONTRACT, CONTRACT, CONTRACT, day, kind, kind])
    db.execute("""
        CREATE OR REPLACE TEMP TABLE accepted AS
        SELECT symbol AS ticker, date_trunc('minute', ts) AS bar_timestamp, expiry, strike, option_type,
               o AS open, h AS high, l AS low, c AS close, v AS volume, oi AS open_interest,
               is_future, count(*) AS copies
        FROM classified WHERE reason IS NULL GROUP BY ALL
    """)
    db.execute("""
        CREATE OR REPLACE TEMP TABLE conflicts AS
        SELECT ticker, bar_timestamp FROM accepted GROUP BY ALL HAVING count(*) > 1
    """)
    db.execute("""
        CREATE OR REPLACE TEMP VIEW clean AS
        SELECT a.* EXCLUDE (copies) FROM accepted a
        ANTI JOIN conflicts USING (ticker, bar_timestamp)
    """)
    rejected = """
        SELECT raw.csv_record, raw.Ticker, raw.Date, raw.Time, raw.Open, raw.High,
               raw.Low, raw.Close, raw.Volume, raw."Open Interest",
               coalesce(raw.reason, 'conflicting_minute') AS reason
        FROM classified raw LEFT JOIN conflicts c
          ON raw.symbol = c.ticker AND date_trunc('minute', raw.ts) = c.bar_timestamp
        WHERE raw.reason IS NOT NULL OR c.ticker IS NOT NULL
    """
    raw_count = db.execute("SELECT count(*) FROM classified").fetchone()[0]
    reasons = dict(db.execute(f"SELECT reason, count(*) FROM ({rejected}) GROUP BY reason").fetchall())
    imported, tickers = db.execute("""
        SELECT count(*), count(DISTINCT ticker) FROM clean WHERE NOT is_future
    """).fetchone()
    gaps = db.execute("""
        SELECT coalesce(sum(greatest(difference - 1, 0)), 0)
        FROM (
            SELECT date_diff('minute', lag(bar_timestamp) OVER (
                PARTITION BY ticker ORDER BY bar_timestamp), bar_timestamp) AS difference
            FROM clean WHERE NOT is_future
        )
    """).fetchone()[0]
    futures_count = db.execute("SELECT count(*) FROM clean WHERE is_future").fetchone()[0]
    rejected_count = sum(reasons.values())
    skipped = raw_count - imported - rejected_count - futures_count
    assert skipped >= 0
    receipt.unlink(missing_ok=True)
    write_parquet(db, """
        SELECT * EXCLUDE (is_future) FROM clean WHERE NOT is_future ORDER BY ticker, bar_timestamp
    """, parquet)
    if kind == "options":
        write_parquet(db, """
            SELECT ticker, bar_timestamp, expiry, open, high, low, close, volume, open_interest
            FROM clean WHERE is_future ORDER BY ticker, bar_timestamp
        """, futures)
        if db.execute("SELECT count(*) FROM read_parquet(?)", [str(futures)]).fetchone()[0] != futures_count:
            raise ValueError(f"Parquet row count mismatch: {futures}")
    if rejected_count:
        write_parquet(db, rejected, rejects)
    else:
        rejects.unlink(missing_ok=True)
    if db.execute("SELECT count(*) FROM read_parquet(?)", [str(parquet)]).fetchone()[0] != imported:
        raise ValueError(f"Parquet row count mismatch: {parquet}")
    record.update(status="imported", source_rows=raw_count, imported_rows=imported,
                  rejected_rows=rejected_count, rejected_by_reason=reasons,
                  futures_rows=futures_count,
                  exact_duplicate_rows=skipped,
                  tickers=tickers, missing_minutes_between_observations=gaps)
    write_json(receipt, record)
    return record


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True, action="append",
                        help="CSV root directory. Repeat for additional roots.")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--date", type=date.fromisoformat, help="Import one YYYY-MM-DD date")
    args = parser.parse_args()
    files = inventory(args.source, args.date)
    days = sorted({day for day, _ in files})
    unpaired = [str(day) for day in days
                if (day, "spot") not in files or (day, "options") not in files]
    args.output.mkdir(parents=True, exist_ok=True)
    lock_path = args.output / ".import.lock"
    with lock_path.open("x", encoding="utf-8"):
        pass
    records = []
    errors = []
    try:
        with duckdb.connect(config={"threads": 2}) as db:
            for index, ((day, kind), paths) in enumerate(sorted(files.items()), 1):
                try:
                    records.append(import_file(db, day, kind, paths, args.output))
                except (OSError, ValueError, duckdb.Error) as exc:
                    errors.append(dict(date=str(day), dataset=kind, error=str(exc)))
                if index % 100 == 0 or index == len(files):
                    print(f"Checked {index}/{len(files)} files ({len(errors)} errors)", flush=True)
        totals = {}
        for kind in ("spot", "options"):
            rows = [record for record in records if record["dataset"] == kind]
            totals[kind] = {"files": len(rows), "duplicate_files": sum(
                len(row["duplicate_files"]) for row in rows)}
            for key in ("source_rows", "imported_rows", "rejected_rows", "exact_duplicate_rows",
                        "futures_rows", "missing_minutes_between_observations"):
                totals[kind][key] = sum(row[key] for row in rows)
        summary = dict(dates=len(days), first_date=str(days[0]), last_date=str(days[-1]),
                       unpaired_dates=unpaired, totals=totals, errors=errors)
        write_json(args.output / "import-report.json", summary | {"files": records})
        print(json.dumps(summary, indent=2))
    finally:
        lock_path.unlink()
    return int(bool(errors or unpaired))


if __name__ == "__main__":
    sys.exit(main())
