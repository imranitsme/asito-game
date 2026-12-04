ALTER TABLE players
  ADD COLUMN money INTEGER NOT NULL DEFAULT 0 CHECK (money >= 0);

CREATE INDEX IF NOT EXISTS players_money_rank
  ON players (money DESC, created_at ASC, telegram_id ASC);
