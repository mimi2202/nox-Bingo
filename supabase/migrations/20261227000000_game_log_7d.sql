-- Admin game totals: all time, last 7 days and last 24 hours, by kind.
create or replace function game_log_stats() returns json
language sql stable security definer set search_path = public as $$
  select json_build_object(
    'all', json_build_object(
      'free',        count(*) filter (where kind = 'free'),
      'solo',        count(*) filter (where kind = 'solo'),
      'multiplayer', count(*) filter (where kind = 'multiplayer'),
      'guestPlays',  coalesce(sum(guest_players), 0),
      'signedInPlays', coalesce(sum(signed_in_players), 0)
    ),
    'last7d', json_build_object(
      'free',        count(*) filter (where kind = 'free' and created_at > now() - interval '7 days'),
      'solo',        count(*) filter (where kind = 'solo' and created_at > now() - interval '7 days'),
      'multiplayer', count(*) filter (where kind = 'multiplayer' and created_at > now() - interval '7 days'),
      'guestPlays',  coalesce(sum(guest_players) filter (where created_at > now() - interval '7 days'), 0),
      'signedInPlays', coalesce(sum(signed_in_players) filter (where created_at > now() - interval '7 days'), 0)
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
