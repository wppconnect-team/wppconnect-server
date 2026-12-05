import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  getResourceHistory,
  ResourceHistory,
  startResourceHistory,
  stopResourceHistory,
} from '../../util/resourceHistory';

function usage(sessions: Array<[string, number, number]>): any {
  return {
    sessions: sessions.map(([name, cpu, memory]) => ({
      sessionName: name,
      status: 'running',
      chromium: {
        processCount: 3,
        pids: [1, 2, 3],
        cpu: { percentage: `${cpu}%`, raw: cpu },
        memory: { mb: '', gb: '', bytes: memory },
      },
      timestamp: '',
    })),
    summary: {},
  };
}

describe('ResourceHistory', () => {
  let history: ResourceHistory;
  const now = 1_800_000_000;

  beforeEach(() => {
    history = new ResourceHistory(':memory:');
  });
  afterEach(() => history.close());

  it('stores samples per session and sums them into the total', () => {
    history.record(
      usage([
        ['a', 10, 100],
        ['b', 20, 300],
      ]),
      now - 60
    );
    history.record(usage([['a', 30, 200]]), now - 30);

    const r = history.query(3600, now);
    expect(Object.keys(r.sessions).sort()).toEqual(['a', 'b']);
    expect(r.bucketSeconds).toBe(30);
    expect(r.total.map((p) => [p.cpu, p.memory])).toEqual([
      [30, 400],
      [30, 200],
    ]);
    expect(r.sessions.a).toHaveLength(2);
  });

  it('ignores samples outside the range and prunes old ones', () => {
    history.record(usage([['a', 5, 50]]), now - 10 * 86400);
    history.record(usage([['a', 7, 70]]), now - 10);

    expect(history.query(3600, now).total).toHaveLength(1);

    history.prune(7, now);
    expect(history.query(30 * 86400, now).total).toHaveLength(1);
  });

  it('skips sessions without chromium data', () => {
    const u = usage([['a', 1, 1]]);
    u.sessions.push({ sessionName: 'idle', status: 'not_running' });
    history.record(u, now);
    expect(Object.keys(history.query(3600, now + 1).sessions)).toEqual(['a']);
  });

  it('uses the next sampler settings after stop and restart', async () => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'resource-history-')
    );
    const firstFile = path.join(directory, 'first.db');
    const secondFile = path.join(directory, 'second.db');
    const collect = (cpu: number) => async () => usage([['session', cpu, cpu]]);
    const firstLogger = { info: jest.fn(), warn: jest.fn() };
    const secondLogger = { info: jest.fn(), warn: jest.fn() };
    const prune = jest.spyOn(ResourceHistory.prototype, 'prune');

    try {
      expect(
        startResourceHistory({
          file: firstFile,
          intervalMs: 60_000,
          retentionDays: 1,
          collect: collect(11),
          logger: firstLogger,
        })
      ).toBe(true);
      const firstHistory = getResourceHistory();
      await stopResourceHistory();
      expect(getResourceHistory()).toBeNull();
      expect(firstLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('sampling every 60s')
      );
      expect(prune).toHaveBeenCalledWith(1);

      const firstReader = new ResourceHistory(firstFile);
      expect(firstReader.query(3600).total[0].cpu).toBe(11);
      firstReader.close();
      prune.mockClear();

      expect(
        startResourceHistory({
          file: secondFile,
          intervalMs: 120_000,
          retentionDays: 3,
          collect: collect(29),
          logger: secondLogger,
        })
      ).toBe(true);
      expect(getResourceHistory()).not.toBe(firstHistory);
      await stopResourceHistory();
      expect(secondLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('sampling every 120s')
      );
      expect(prune).toHaveBeenCalledWith(3);

      const secondReader = new ResourceHistory(secondFile);
      expect(secondReader.query(3600).total[0].cpu).toBe(29);
      secondReader.close();
    } finally {
      await stopResourceHistory();
      prune.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
