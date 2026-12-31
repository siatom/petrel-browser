const { DatabaseSync } = require('node:sqlite');

const recentSiteWindow = 30 * 24 * 60 * 60 * 1000;

function openHistory(filename) {
  const database = new DatabaseSync(filename);
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS site_icons (
      origin TEXT PRIMARY KEY,
      favicon TEXT NOT NULL,
      visitId INTEGER NOT NULL REFERENCES visits(id) ON DELETE CASCADE
    );
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS visits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      visitedAt INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS visits_recent ON visits (visitedAt DESC, id DESC);
  `);
  if (!database.prepare('PRAGMA table_info(visits)').all().some(column => column.name === 'visitCount')) {
    database.exec('ALTER TABLE visits ADD COLUMN visitCount INTEGER NOT NULL DEFAULT 1');
  }

  const record = database.prepare(`
    INSERT INTO visits (url, title, visitedAt, visitCount) VALUES (?, ?, ?, 1)
    ON CONFLICT(url) DO UPDATE SET
      visitedAt = excluded.visitedAt,
      visitCount = CASE WHEN visits.visitedAt >= ? THEN visits.visitCount + 1 ELSE 1 END
    RETURNING id
  `);
  const rename = database.prepare('UPDATE visits SET title = ? WHERE id = ? AND title <> ?');
  const recentSites = database.prepare(`
    SELECT url, title, visitedAt, visitCount FROM visits
    WHERE visitedAt >= ? ORDER BY visitedAt DESC, id DESC LIMIT 500
  `);
  const recent = database.prepare('SELECT * FROM visits ORDER BY visitedAt DESC, id DESC LIMIT ? OFFSET ?');
  const recentSearch = database.prepare(`
    SELECT * FROM (
      SELECT * FROM visits ORDER BY visitedAt DESC, id DESC LIMIT 2000
    )
    WHERE instr(lower(title), lower(?)) > 0 OR instr(lower(url), lower(?)) > 0
    ORDER BY visitedAt DESC, id DESC LIMIT ?
  `);
  const search = database.prepare(`
    SELECT * FROM visits
    WHERE instr(lower(title), lower(?)) > 0 OR instr(lower(url), lower(?)) > 0
    ORDER BY visitedAt DESC, id DESC LIMIT ? OFFSET ?
  `);
  // FTS5 trigram 索引加速全表搜索；运行环境不支持 FTS5 时回退 instr 扫描。
  let ftsSearch = null;
  try {
    const existed = Boolean(database.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'visits_fts'").get());
    database.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS visits_fts USING fts5(title, url, content='visits', content_rowid='id', tokenize='trigram');
      CREATE TRIGGER IF NOT EXISTS visits_fts_ai AFTER INSERT ON visits BEGIN
        INSERT INTO visits_fts(rowid, title, url) VALUES (new.id, new.title, new.url);
      END;
      CREATE TRIGGER IF NOT EXISTS visits_fts_ad AFTER DELETE ON visits BEGIN
        INSERT INTO visits_fts(visits_fts, rowid, title, url) VALUES ('delete', old.id, old.title, old.url);
      END;
      CREATE TRIGGER IF NOT EXISTS visits_fts_au AFTER UPDATE OF title, url ON visits BEGIN
        INSERT INTO visits_fts(visits_fts, rowid, title, url) VALUES ('delete', old.id, old.title, old.url);
        INSERT INTO visits_fts(rowid, title, url) VALUES (new.id, new.title, new.url);
      END;
    `);
    if (!existed) database.exec("INSERT INTO visits_fts(visits_fts) VALUES('rebuild')");
    ftsSearch = database.prepare(`
      SELECT * FROM visits
      WHERE id IN (SELECT rowid FROM visits_fts WHERE visits_fts MATCH ?)
      ORDER BY visitedAt DESC, id DESC LIMIT ? OFFSET ?
    `);
  } catch {
    ftsSearch = null;
  }
  function ftsPhrase(query) {
    return '"' + query.replace(/"/g, '""') + '"';
  }
  const lookup = database.prepare('SELECT url FROM visits WHERE id = ?');
  const remove = database.prepare('DELETE FROM visits WHERE id = ?');
  const clearRange = database.prepare('DELETE FROM visits WHERE visitedAt >= ? AND instr(url, ?) = 1');
  const clear = database.prepare('DELETE FROM visits');

  if (!database.prepare('PRAGMA table_info(site_icons)').all().some(column => column.name === 'darkFavicon')) {
    database.exec('ALTER TABLE site_icons ADD COLUMN darkFavicon TEXT');
  }
  const icon = database.prepare('SELECT CASE WHEN ? THEN coalesce(darkFavicon, favicon) ELSE favicon END AS favicon FROM site_icons WHERE origin = ?');
  const batchIconStmts = new Map();
  function batchIconStmt(count) {
    let statement = batchIconStmts.get(count);
    if (!statement) {
      statement = database.prepare(`SELECT origin, CASE WHEN ? THEN coalesce(darkFavicon, favicon) ELSE favicon END AS favicon FROM site_icons WHERE origin IN (${Array.from({ length: count }, () => '?').join(',')})`);
      batchIconStmts.set(count, statement);
    }
    return statement;
  }
  const saveIcon = database.prepare(`
    INSERT INTO site_icons (origin, favicon, visitId)
    SELECT ?, ?, id FROM visits WHERE id = ?
    ON CONFLICT(origin) DO UPDATE SET favicon = excluded.favicon, visitId = excluded.visitId
    WHERE favicon <> excluded.favicon
  `);
  const saveDarkIcon = database.prepare(`
    INSERT INTO site_icons (origin, favicon, darkFavicon, visitId)
    SELECT ?, ?, ?, id FROM visits WHERE id = ?
    ON CONFLICT(origin) DO UPDATE SET darkFavicon = excluded.darkFavicon, visitId = excluded.visitId
    WHERE darkFavicon IS NOT excluded.darkFavicon
  `);
  const prune = database.prepare('DELETE FROM site_icons WHERE rowid IN (SELECT rowid FROM site_icons ORDER BY rowid DESC LIMIT -1 OFFSET 512)');

  const pendingTitles = new Map();
  const writtenTitles = new Map();
  let titleTimer;

  function flushTitles() {
    if (titleTimer) {
      clearTimeout(titleTimer);
      titleTimer = undefined;
    }
    if (!pendingTitles.size) return;
    const entries = [...pendingTitles];
    pendingTitles.clear();
    database.exec('BEGIN');
    try {
      for (const [id, title] of entries) {
        rename.run(title, id, title);
        writtenTitles.set(id, title);
      }
      database.exec('COMMIT');
    } catch {
      database.exec('ROLLBACK');
    }
    if (writtenTitles.size > 1024) {
      for (const id of writtenTitles.keys()) {
        if (writtenTitles.size <= 1024) break;
        writtenTitles.delete(id);
      }
    }
  }

  function queueTitle(id, title) {
    const previous = pendingTitles.has(id) ? pendingTitles.get(id) : writtenTitles.get(id);
    if (previous === title) return false;
    pendingTitles.set(id, title);
    if (!titleTimer) titleTimer = setTimeout(flushTitles, 250);
    return true;
  }

  return {
    icon: (origin, dark) => icon.get(Number(dark), origin)?.favicon,
    icons(origins, dark) {
      const list = [...new Set(origins)];
      const result = new Map();
      const flag = Number(dark);
      for (let index = 0; index < list.length; index += 400) {
        const chunk = list.slice(index, index + 400);
        for (const row of batchIconStmt(chunk.length).all(flag, ...chunk)) result.set(row.origin, row.favicon);
      }
      return result;
    },
    saveIcon(origin, favicon, visitId, dark) {
      const result = dark ? saveDarkIcon.run(origin, favicon, favicon, visitId) : saveIcon.run(origin, favicon, visitId);
      if (result.changes) prune.run();
    },
    visit: (url, time) => record.get(url, url, time, time - recentSiteWindow).id,
    title: queueTitle,
    topSites(limit, dark, now = Date.now()) {
      const sites = new Map();
      for (const row of recentSites.all(now - recentSiteWindow)) {
        let origin;
        let hostname;
        try {
          const parsed = new URL(row.url);
          origin = parsed.origin;
          hostname = parsed.hostname.replace(/^www\./i, '');
        } catch {
          continue;
        }
        const count = Math.max(1, row.visitCount || 1);
        let site = sites.get(origin);
        if (!site) {
          site = { origin, hostname, score: 0, best: row, visitedAt: row.visitedAt };
          sites.set(origin, site);
        }
        site.score += count;
        if (row.visitedAt > site.visitedAt) site.visitedAt = row.visitedAt;
        if (count > Math.max(1, site.best.visitCount || 1)) site.best = row;
      }
      return [...sites.values()]
        .sort((a, b) => b.score - a.score || b.visitedAt - a.visitedAt)
        .slice(0, limit)
        .map(site => {
          const title = site.best.title.replace(/\s+/g, ' ').trim();
          return {
            url: site.best.url,
            title: title && title !== site.best.url && !/^https?:\/\//i.test(title) ? title : site.hostname,
            favicon: icon.get(Number(dark), site.origin)?.favicon,
          };
        });
    },
    list: (query, offset) => {
      const size = 50;
      let rows;
      if (!query) {
        rows = recent.all(size + 1, offset);
      } else if (ftsSearch && [...query].length >= 3) {
        try {
          rows = ftsSearch.all(ftsPhrase(query), size + 1, offset);
        } catch {
          rows = search.all(query, query, size + 1, offset);
        }
      } else {
        rows = search.all(query, query, size + 1, offset);
      }
      return { rows: rows.slice(0, size), hasMore: rows.length > size };
    },
    suggest: (query, limit = 50) => query ? recentSearch.all(query, query, limit) : recent.all(limit, 0),
    url: id => lookup.get(id)?.url,
    remove: id => remove.run(id),
    removeMany(ids) {
      let removed = 0;
      database.exec('BEGIN');
      try {
        for (const id of ids) removed += remove.run(id).changes;
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
      return removed;
    },
    clearRange: (origin, since) => clearRange.run(since, origin ? origin + '/' : ''),
    clear: () => clear.run(),
    close: () => {
      flushTitles();
      database.close();
    },
  };
}

module.exports = { openHistory };
