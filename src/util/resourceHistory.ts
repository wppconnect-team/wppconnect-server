/*
 * Copyright 2026 WPPConnect Team
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Resource usage history for the admin portal.
 *
 * A sampler reads SessionResourceMonitor every `historyInterval` ms and stores
 * one row per running session in a small SQLite file (node:sqlite, built into
 * Node 22+, so no native dependency). Rows older than `historyRetentionDays`
 * are pruned. If node:sqlite is unavailable the history is simply disabled and
 * the rest of the server keeps working.
 */
import type { DatabaseSync } from 'node:sqlite';

import fs from 'fs';
import path from 'path';

import type { AllSessionsUsageResult } from './SessionResourceMonitor';

export interface HistoryPoint {
  ts: number;
  cpu: number;
  memory: number;
  processes: number;
}

export interface HistoryResult {
  from: number;
  to: number;
  bucketSeconds: number;
  total: HistoryPoint[];
  sessions: Record<string, HistoryPoint[]>;
}

const MAX_POINTS = 120;

export class ResourceHistory {
  private db: DatabaseSync;

  constructor(file: string) {
    // Loaded lazily so environments without node:sqlite never fail at import.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { DatabaseSync: Database } = require('node:sqlite');
    if (file !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    }
    this.db = new Database(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS samples (
        ts INTEGER NOT NULL,
        session TEXT NOT NULL,
        cpu REAL NOT NULL,
        memory INTEGER NOT NULL,
        processes INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS samples_ts ON samples (ts);
      CREATE INDEX IF NOT EXISTS samples_session_ts ON samples (session, ts);
    `);
  }

  /** Store one sampling round. `ts` is unix seconds. */
  record(usage: AllSessionsUsageResult, ts = Math.floor(Date.now() / 1000)) {
    const insert = this.db.prepare(
      'INSERT INTO samples (ts, session, cpu, memory, processes) VALUES (?, ?, ?, ?, ?)'
    );
    this.db.exec('BEGIN');
    try {
      for (const s of usage.sessions) {
        if (!s.chromium) continue;
        insert.run(
          ts,
          s.sessionName,
          s.chromium.cpu.raw,
          s.chromium.memory.bytes,
          s.chromium.processCount
        );
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  prune(retentionDays: number, now = Math.floor(Date.now() / 1000)) {
    this.db
      .prepare('DELETE FROM samples WHERE ts < ?')
      .run(now - Math.floor(retentionDays * 86400));
  }

  /**
   * Averages samples into at most MAX_POINTS buckets over the last
   * `rangeSeconds`. `total` sums all sessions per sampling round first, then
   * averages per bucket, so it reflects what the machine was really using.
   */
  query(
    rangeSeconds: number,
    now = Math.floor(Date.now() / 1000)
  ): HistoryResult {
    const from = now - rangeSeconds;
    const bucket = Math.max(1, Math.ceil(rangeSeconds / MAX_POINTS));

    const perSession = this.db
      .prepare(
        `SELECT (ts / ?) * ? AS b, session,
                AVG(cpu) AS cpu, AVG(memory) AS memory, AVG(processes) AS processes
           FROM samples WHERE ts >= ?
          GROUP BY b, session ORDER BY b`
      )
      .all(bucket, bucket, from) as any[];

    const total = this.db
      .prepare(
        `SELECT (ts / ?) * ? AS b,
                AVG(cpu) AS cpu, AVG(memory) AS memory, AVG(processes) AS processes
           FROM (SELECT ts, SUM(cpu) AS cpu, SUM(memory) AS memory,
                        SUM(processes) AS processes
                   FROM samples WHERE ts >= ? GROUP BY ts)
          GROUP BY b ORDER BY b`
      )
      .all(bucket, bucket, from) as any[];

    const toPoint = (r: any): HistoryPoint => ({
      ts: Number(r.b),
      cpu: Number(r.cpu),
      memory: Number(r.memory),
      processes: Number(r.processes),
    });

    const sessions: Record<string, HistoryPoint[]> = {};
    for (const r of perSession) {
      (sessions[r.session] ||= []).push(toPoint(r));
    }

    return {
      from,
      to: now,
      bucketSeconds: bucket,
      total: total.map(toPoint),
      sessions,
    };
  }

  close() {
    this.db.close();
  }
}

interface ResourceHistorySampler {
  history: ResourceHistory;
  timer: NodeJS.Timeout | null;
  activeTick: Promise<void> | null;
}

let sampler: ResourceHistorySampler | null = null;

export function getResourceHistory(): ResourceHistory | null {
  return sampler?.history ?? null;
}

export interface HistorySamplerOptions {
  file: string;
  intervalMs: number;
  retentionDays: number;
  collect: () => Promise<AllSessionsUsageResult>;
  logger?: { info: (m: string) => void; warn: (m: string) => void };
}

/** Starts the background sampler. Safe to call once; later calls are no-ops. */
export function startResourceHistory(opts: HistorySamplerOptions): boolean {
  if (sampler) return true;
  let history: ResourceHistory;
  try {
    history = new ResourceHistory(opts.file);
  } catch (error: any) {
    opts.logger?.warn(
      `[resource-history] disabled, could not open ${opts.file}: ${error?.message}`
    );
    return false;
  }

  const current: ResourceHistorySampler = {
    history,
    timer: null,
    activeTick: null,
  };
  sampler = current;
  let rounds = 0;
  const tick = () => {
    if (current.activeTick || sampler !== current) return;
    const activeTick = (async () => {
      try {
        const usage = await opts.collect();
        history.record(usage);
        // Prune roughly once an hour.
        if (
          rounds++ % Math.max(1, Math.round(3600000 / opts.intervalMs)) ===
          0
        ) {
          history.prune(opts.retentionDays);
        }
      } catch (error: any) {
        opts.logger?.warn(
          `[resource-history] sample failed: ${error?.message}`
        );
      }
    })();
    current.activeTick = activeTick;
    void activeTick.then(() => {
      if (current.activeTick === activeTick) current.activeTick = null;
    });
  };

  current.timer = setInterval(tick, opts.intervalMs);
  current.timer.unref();
  tick();
  opts.logger?.info(
    `[resource-history] sampling every ${Math.round(
      opts.intervalMs / 1000
    )}s into ${opts.file}`
  );
  return true;
}

export async function stopResourceHistory(): Promise<void> {
  const current = sampler;
  if (!current) return;
  sampler = null;
  if (current.timer) clearInterval(current.timer);
  await current.activeTick;
  current.history.close();
}
