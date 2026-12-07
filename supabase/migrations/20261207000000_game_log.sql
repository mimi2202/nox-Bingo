-- One row per finished game, free (guest) games included, so the admin
-- can count every game played. Written only by the server (service key).

create table game_log (
  id                 bigint generated always as identity primary key,
  created_at         timestamptz not null default now(),
  room_code          text not null,
  kind               text not null check (kind in ('free', 'solo', 'multiplayer')),
  players            int  not null,
  signed_in_players  int  not null,   -- players logged in to an account
  guest_players      int  not null,   -- players not logged in
  oren_entries       int  not null,   -- paid entries, by currency
  sol_entries        int  not null,
  winners            int  not null,   -- 0 when no one won
  balls_drawn        int  not null
);
create index game_log_created_at on game_log(created_at);
alter table game_log enable row level security;   -- no public policies: only the server touches it

-- Totals for the admin dashboard: all time and the last 24 hours, by kind.
create function game_log_stats() returns json
language sql stable security definer set search_path = public as $$
  select json_build_object(
    'all', json_build_object(
      'free',        count(*) filter (where kind = 'free'),
      'solo',        count(*) filter (where kind = 'solo'),
      'multiplayer', count(*) filter (where kind = 'multiplayer'),
      'guestPlays',  coalesce(sum(guest_players), 0),
      'signedInPlays', coalesce(sum(signed_in_players), 0)
    ),
    'last24h', json_build_object(
      'free',        count(*) filter (where kind = 'free' and created_at > now() - interval '24 hours'),
      'solo',        count(*) filter (where kind = 'solo' and created_at > now() - interval '24 hours'),
      'multiplayer', count(*) filter (where kind = 'multiplayer' and created_at > now() - interval '24 hours'),
      'guestPlays',  coalesce(sum(guest_players) filter (where created_at > now() - interval '24 hours'), 0),
      'signedInPlays', coalesce(sum(signed_in_players) filter (where created_at > now() - interval '24 hours'), 0)
    )
  )
  from game_log;
$$;
revoke all on function game_log_stats() from public, anon, authenticated;
