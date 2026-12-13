#!/usr/bin/env python3
"""Where did a slow submit spend its time? (Phase 3 burst-stall investigation.)

    python3 scripts/analyze-timing.py <client.csv> <nginx-timing.log> [slow_ms=500]

Joins load_test.py's per-request CSV (JUDGE_TIMING_CSV) with Nginx's timing log on the
Idempotency-Key and splits each request's time (from the moment it got an in-flight
slot) into:

    before Nginx  client start -> Nginx starts the request ($msec - $request_time):
                  the client opening a TCP connection (or reusing one) and sending
    in Nginx      $request_time, of which upstream connect / first byte is the API
    after Nginx   Nginx done -> client has the answer

Prints percentiles for all requests and for the slow ones (> slow_ms), so a stall
shows up in the hop that causes it. Same machine, same clock for both sides.
"""
import csv
import sys


def pct(values, p):
    if not values:
        return float("nan")
    s = sorted(values)
    return s[min(len(s) - 1, max(0, int(round(p / 100 * len(s))) - 1))]


def num(text):
    # Nginx writes "-" when there was no upstream; several values if it retried.
    try:
        return float(text.split(",")[-1].strip())
    except ValueError:
        return float("nan")


def main():
    csv_path, log_path = sys.argv[1], sys.argv[2]
    slow_ms = float(sys.argv[3]) if len(sys.argv) > 3 else 500.0
    nginx = {}
    with open(log_path) as f:
        for line in f:
            parts = line.split()
            if len(parts) < 8:
                continue
            msec, req, conn, header, resp, status, addr, key = parts[:8]
            nginx[key] = dict(done=float(msec), req=float(req), conn=num(conn), header=num(header), addr=addr)

    rows = []
    with open(csv_path) as f:
        for r in csv.DictReader(f):
            n = nginx.get(r["key"])
            started, answered = float(r["started"]), float(r["answered"])
            row = dict(total=(answered - started) * 1000, wait=(started - float(r["queued"])) * 1000, matched=n is not None)
            if n:
                row["before"] = (n["done"] - n["req"] - started) * 1000
                row["in_nginx"] = n["req"] * 1000
                row["up_connect"] = n["conn"] * 1000
                row["up_header"] = n["header"] * 1000
                row["after"] = (answered - n["done"]) * 1000
                row["addr"] = n["addr"]
            rows.append(row)

    matched = [r for r in rows if r["matched"]]
    slow = [r for r in matched if r["total"] > slow_ms]
    print(f"requests: {len(rows)}, matched in the Nginx log: {len(matched)}, slow (> {slow_ms:.0f} ms): {len(slow)}")
    cols = ["total", "before", "in_nginx", "up_connect", "up_header", "after"]
    print("%-18s" % "ms (p50/p95/max)" + "".join("%22s" % c for c in cols))
    for name, group in (("all", matched), ("slow", slow)):
        if not group:
            continue
        cells = []
        for c in cols:
            v = [r[c] for r in group if r.get(c) == r.get(c)]  # drop NaN
            cells.append("%22s" % ("%.0f/%.0f/%.0f" % (pct(v, 50), pct(v, 95), max(v) if v else float("nan"))))
        print("%-18s" % name + "".join(cells))
    if slow:
        by = {}
        for r in slow:
            hop = max(("before", "in_nginx", "after"), key=lambda c: r.get(c, 0))
            by[hop] = by.get(hop, 0) + 1
        print("slow requests by the hop that took longest:", ", ".join(f"{k} {v}" for k, v in sorted(by.items())))
        replicas = {}
        for r in slow:
            replicas[r.get("addr", "?")] = replicas.get(r.get("addr", "?"), 0) + 1
        print("slow requests by API replica:", ", ".join(f"{k} {v}" for k, v in sorted(replicas.items())))


if __name__ == "__main__":
    main()
