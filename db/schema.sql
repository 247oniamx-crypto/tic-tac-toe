CREATE TABLE IF NOT EXISTS players (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  friend_code CHAR(5) NOT NULL UNIQUE CHECK (friend_code ~ '^[0-9]{5}$'),
  display_name VARCHAR(24) NOT NULL DEFAULT 'Teddy Player',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS player_sessions (
  token_hash CHAR(64) PRIMARY KEY,
  player_id BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS player_sessions_expiry_idx ON player_sessions(expires_at);

CREATE TABLE IF NOT EXISTS game_rooms (
  id UUID PRIMARY KEY,
  host_player_id BIGINT NOT NULL REFERENCES players(id),
  room_code CHAR(6) NOT NULL UNIQUE,
  status VARCHAR(12) NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','playing','finished','cancelled')),
  player_limit SMALLINT NOT NULL CHECK (player_limit BETWEEN 2 AND 8),
  board_size SMALLINT NOT NULL CHECK (board_size = player_limit + 1),
  board JSONB NOT NULL DEFAULT '[]'::jsonb,
  turn_index SMALLINT NOT NULL DEFAULT 0,
  winner_player_id BIGINT REFERENCES players(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS game_rooms_status_idx ON game_rooms(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS room_players (
  room_id UUID NOT NULL REFERENCES game_rooms(id) ON DELETE CASCADE,
  player_id BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  seat_index SMALLINT NOT NULL,
  mark VARCHAR(8) NOT NULL,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (room_id, player_id),
  UNIQUE (room_id, seat_index),
  UNIQUE (room_id, mark)
);

CREATE TABLE IF NOT EXISTS friend_invites (
  id UUID PRIMARY KEY,
  sender_player_id BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  recipient_player_id BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  room_id UUID REFERENCES game_rooms(id) ON DELETE CASCADE,
  status VARCHAR(12) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined','expired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ,
  CHECK (sender_player_id <> recipient_player_id)
);
CREATE INDEX IF NOT EXISTS friend_invites_recipient_pending_idx ON friend_invites(recipient_player_id, status, expires_at);

CREATE TABLE IF NOT EXISTS game_moves (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  room_id UUID NOT NULL REFERENCES game_rooms(id) ON DELETE CASCADE,
  player_id BIGINT NOT NULL REFERENCES players(id),
  move_number INTEGER NOT NULL,
  cell_index SMALLINT NOT NULL,
  mark VARCHAR(8) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (room_id, move_number),
  UNIQUE (room_id, cell_index)
);

CREATE TABLE IF NOT EXISTS host_messages (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  room_id UUID NOT NULL REFERENCES game_rooms(id) ON DELETE CASCADE,
  player_id BIGINT NOT NULL REFERENCES players(id),
  message VARCHAR(240) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS room_settings (
  room_id UUID PRIMARY KEY REFERENCES game_rooms(id) ON DELETE CASCADE,
  commentary_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  beer_side_mode BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE OR REPLACE VIEW active_friend_invites AS
SELECT i.id, i.sender_player_id, s.friend_code AS sender_code, s.display_name AS sender_name,
       i.recipient_player_id, r.friend_code AS recipient_code, i.room_id,
       i.status, i.created_at, i.expires_at
FROM friend_invites i
JOIN players s ON s.id = i.sender_player_id
JOIN players r ON r.id = i.recipient_player_id
WHERE i.status = 'pending' AND i.expires_at > NOW();

DELETE FROM player_sessions WHERE expires_at <= NOW();
UPDATE friend_invites SET status = 'expired' WHERE status = 'pending' AND expires_at <= NOW();