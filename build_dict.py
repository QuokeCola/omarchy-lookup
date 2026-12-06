#!/usr/bin/env python3
"""Turn ECDICT's ecdict.csv into a small sqlite database for instant lookups."""
import csv, sqlite3, sys, os
src, dst = sys.argv[1], sys.argv[2]
csv.field_size_limit(1 << 24)
if os.path.exists(dst): os.remove(dst)
db = sqlite3.connect(dst)
db.execute("create table dict (word text primary key, phonetic text, definition text, translation text, exchange text) without rowid")
rows = {}
with open(src, newline="", encoding="utf-8") as f:
    for r in csv.DictReader(f):
        w = r["word"].strip().lower()
        if w and w not in rows and (r["translation"] or r["definition"]):
            rows[w] = (w, r["phonetic"], r["definition"].replace("\\n", "\n"), r["translation"].replace("\\n", "\n"), r["exchange"])
db.executemany("insert into dict values (?,?,?,?,?)", rows.values())
db.commit(); db.execute("vacuum"); db.close()
print(len(rows), "entries")
