CREATE TABLE shadowbans (
  player_id TEXT PRIMARY KEY REFERENCES players(player_id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  banned_by TEXT NOT NULL,
  banned_at INTEGER NOT NULL
);

ALTER TABLE whiteboard_archive ADD COLUMN shadowbanned INTEGER NOT NULL DEFAULT 0;

INSERT INTO shadowbans (player_id, reason, banned_by, banned_at)
SELECT player_id, 'Abusive whiteboard activity', 'initial-moderation', unixepoch() * 1000
FROM players WHERE player_id = 'feather-dizzy-pickle-cat-56';
