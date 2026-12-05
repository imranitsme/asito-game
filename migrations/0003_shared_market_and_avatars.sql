ALTER TABLE players
  ADD COLUMN avatar_data TEXT;

ALTER TABLE players
  ADD COLUMN avatar_unlocked INTEGER NOT NULL DEFAULT 0
  CHECK (avatar_unlocked IN (0, 1));

CREATE TABLE market_event (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  brand TEXT NOT NULL,
  multiplier REAL NOT NULL CHECK (multiplier > 0),
  expires_at INTEGER NOT NULL
);

CREATE TABLE player_listings (
  listing_id TEXT PRIMARY KEY,
  seller_id TEXT NOT NULL REFERENCES players (telegram_id),
  local_item_id INTEGER NOT NULL,
  model_id INTEGER NOT NULL CHECK (model_id > 0),
  condition INTEGER NOT NULL CHECK (condition BETWEEN 0 AND 4),
  price INTEGER NOT NULL CHECK (price > 0),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'sold', 'withdrawn')),
  created_at INTEGER NOT NULL,
  UNIQUE (seller_id, local_item_id)
);

CREATE INDEX player_listings_open
  ON player_listings (status, created_at DESC);

CREATE TABLE trade_requests (
  request_id TEXT PRIMARY KEY,
  listing_id TEXT NOT NULL REFERENCES player_listings (listing_id),
  seller_id TEXT NOT NULL REFERENCES players (telegram_id),
  buyer_id TEXT NOT NULL REFERENCES players (telegram_id),
  buyer_name TEXT NOT NULL,
  offer_price INTEGER NOT NULL CHECK (offer_price > 0),
  message TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'declined')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (seller_id <> buyer_id)
);

CREATE INDEX trade_requests_participants
  ON trade_requests (seller_id, buyer_id, status, created_at DESC);
