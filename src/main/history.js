const { DatabaseSync } = require('node:sqlite');

function openHistory(filename) {
  const database = new DatabaseSync(filename);
  database.exec(`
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

  const record = database.prepare(`
    INSERT INTO visits (url, title, visitedAt) VALUES (?, ?, ?)
    ON CONFLICT(url) DO UPDATE SET visitedAt = excluded.visitedAt
    RETURNING id
  `);
  const rename = database.prepare('UPDATE visits SET title = ? WHERE id = ? AND title <> ?');
  const recent = database.prepare('SELECT * FROM visits ORDER BY visitedAt DESC, id DESC LIMIT ? OFFSET ?');
  const search = database.prepare(`
    SELECT * FROM visits
    WHERE instr(lower(title), lower(?)) > 0 OR instr(lower(url), lower(?)) > 0
    ORDER BY visitedAt DESC, id DESC LIMIT ? OFFSET ?
  `);
  const lookup = database.prepare('SELECT url FROM visits WHERE id = ?');
  const remove = database.prepare('DELETE FROM visits WHERE id = ?');
  const clearRange = database.prepare('DELETE FROM visits WHERE visitedAt >= ? AND instr(url, ?) = 1');
  const clear = database.prepare('DELETE FROM visits');

  if (!database.prepare('PRAGMA table_info(site_icons)').all().some(column => column.name === 'darkFavicon')) {
    database.exec('ALTER TABLE site_icons ADD COLUMN darkFavicon TEXT');
  }
  const icon = database.prepare('SELECT CASE WHEN ? THEN coalesce(darkFavicon, favicon) ELSE favicon END AS favicon FROM site_icons WHERE origin = ?');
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

  return {
    icon: (origin, dark) => icon.get(Number(dark), origin)?.favicon,
    saveIcon(origin, favicon, visitId, dark) {
      const result = dark ? saveDarkIcon.run(origin, favicon, favicon, visitId) : saveIcon.run(origin, favicon, visitId);
      if (result.changes) prune.run();
    },
    visit: (url, time) => record.get(url, url, time).id,
    title: (id, title) => rename.run(title, id, title).changes > 0,
    list: (query, offset) => {
      const size = 50;
      const rows = query ? search.all(query, query, size + 1, offset) : recent.all(size + 1, offset);
      return { rows: rows.slice(0, size), hasMore: rows.length > size };
    },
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
    close: () => database.close(),
  };
}

module.exports = { openHistory };
