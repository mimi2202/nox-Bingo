-- Referrals: every player with an account has an invite code. A friend
-- who signs up through it and then plays a paid game "qualifies"; every
-- N qualified friends earn the referrer NOX points and free games.
-- Only the game server touches these tables (service key).

create table referral_codes (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  code       text not null unique check (code ~ '^[A-Za-z0-9]{6,16}$'),
  created_at timestamptz not null default now()
);

create table referrals (
  referred_user_id uuid primary key references auth.users(id) on delete cascade,
  referrer_user_id uuid not null references auth.users(id) on delete cascade,
  created_at       timestamptz not null default now(),
  qualified_at     timestamptz,
  check (referred_user_id <> referrer_user_id)
);
create index referrals_referrer on referrals(referrer_user_id);

create table referral_rewards (
  user_id          uuid primary key references auth.users(id) on delete cascade,
  rewards_granted  int not null default 0,  -- reward rounds earned so far
  nox_total        int not null default 0,  -- NOX ever earned from referrals
  nox_pending      int not null default 0,  -- NOX not yet added to the player's balance
  free_games       int not null default 0,  -- free games ever earned
  free_games_used  int not null default 0,
  updated_at       timestamptz not null default now(),
  check (free_games_used >= 0 and free_games_used <= free_games and nox_pending >= 0)
);

alter table referral_codes enable row level security;
alter table referrals enable row level security;
alter table referral_rewards enable row level security;

-- The player's invite code, creating it (with the given candidate) the
-- first time. Returns null if the candidate was taken; call again with
-- another candidate.
create function referral_code_for(p_user uuid, p_candidate text) returns text
language plpgsql security definer set search_path = public as $$
declare v_code text;
begin
  select code into v_code from referral_codes where user_id = p_user;
  if v_code is not null then return v_code; end if;
  insert into referral_codes(user_id, code) values (p_user, p_candidate)
    on conflict do nothing;
  select code into v_code from referral_codes where user_id = p_user;
  return v_code;
end $$;

-- Links a new account to the code it signed up with. Returns one of:
-- 'ok', 'unknown_code', 'self', 'already_referred', 'too_old'.
create function claim_referral(p_referred uuid, p_code text, p_max_account_age_hours int) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_referrer uuid;
  v_created timestamptz;
begin
  select user_id into v_referrer from referral_codes where code = p_code;
  if v_referrer is null then return 'unknown_code'; end if;
  if v_referrer = p_referred then return 'self'; end if;
  if exists (select 1 from referrals where referred_user_id = p_referred) then return 'already_referred'; end if;
  select created_at into v_created from auth.users where id = p_referred;
  if v_created is null or v_created < now() - make_interval(hours => p_max_account_age_hours) then
    return 'too_old';
  end if;
  insert into referrals(referred_user_id, referrer_user_id) values (p_referred, v_referrer)
    on conflict do nothing;
  return 'ok';
end $$;

-- Called when an account pays for a game. The first time, its referral
-- qualifies, and the referrer gets any reward rounds now due.
-- Returns {"referrer": uuid or null, "rounds": rounds just granted}.
create function qualify_referral(p_referred uuid, p_per_reward int, p_nox int, p_free_games int) returns json
language plpgsql security definer set search_path = public as $$
declare
  v_referrer uuid;
  v_qualified int;
  v_granted int;
  v_due int;
begin
  update referrals set qualified_at = now()
    where referred_user_id = p_referred and qualified_at is null
    returning referrer_user_id into v_referrer;
  if v_referrer is null then return json_build_object('referrer', null, 'rounds', 0); end if;

  insert into referral_rewards(user_id) values (v_referrer) on conflict do nothing;
  -- Lock the referrer's row so two friends qualifying at once can't both
  -- grant the same round.
  select rewards_granted into v_granted from referral_rewards where user_id = v_referrer for update;
  select count(*) into v_qualified from referrals where referrer_user_id = v_referrer and qualified_at is not null;
  v_due := greatest(0, v_qualified / greatest(p_per_reward, 1) - v_granted);
  if v_due > 0 then
    update referral_rewards set
      rewards_granted = rewards_granted + v_due,
      nox_total = nox_total + v_due * p_nox,
      nox_pending = nox_pending + v_due * p_nox,
      free_games = free_games + v_due * p_free_games,
      updated_at = now()
    where user_id = v_referrer;
  end if;
  return json_build_object('referrer', v_referrer, 'rounds', v_due);
end $$;

-- Hands over NOX not yet added to the player's balance (and clears it).
create function take_referral_nox(p_user uuid) returns int
language plpgsql security definer set search_path = public as $$
declare v_amount int;
begin
  select nox_pending into v_amount from referral_rewards where user_id = p_user for update;
  if coalesce(v_amount, 0) > 0 then
    update referral_rewards set nox_pending = 0, updated_at = now() where user_id = p_user;
  end if;
  return coalesce(v_amount, 0);
end $$;

-- Uses one free game. Returns true if the player had one.
create function use_referral_free_game(p_user uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update referral_rewards set free_games_used = free_games_used + 1, updated_at = now()
    where user_id = p_user and free_games_used < free_games;
  return found;
end $$;

-- Gives back a free game whose game never started.
create function refund_referral_free_game(p_user uuid) returns void
language sql security definer set search_path = public as $$
  update referral_rewards set free_games_used = free_games_used - 1, updated_at = now()
    where user_id = p_user and free_games_used > 0;
$$;

-- Everything the invite panel shows.
create function referral_summary(p_user uuid) returns json
language sql stable security definer set search_path = public as $$
  select json_build_object(
    'invited',   (select count(*) from referrals where referrer_user_id = p_user),
    'qualified', (select count(*) from referrals where referrer_user_id = p_user and qualified_at is not null),
    'rewardsGranted', coalesce((select rewards_granted from referral_rewards where user_id = p_user), 0),
    'noxTotal',  coalesce((select nox_total from referral_rewards where user_id = p_user), 0),
    'freeGames', coalesce((select free_games - free_games_used from referral_rewards where user_id = p_user), 0)
  );
$$;

-- Totals for the admin dashboard.
create function referral_stats() returns json
language sql stable security definer set search_path = public as $$
  select json_build_object(
    'invited',   (select count(*) from referrals),
    'qualified', (select count(*) from referrals where qualified_at is not null),
    'rewards',   coalesce((select sum(rewards_granted) from referral_rewards), 0),
    'freeGamesUsed', coalesce((select sum(free_games_used) from referral_rewards), 0)
  );
$$;

revoke all on function referral_code_for(uuid, text) from public, anon, authenticated;
revoke all on function claim_referral(uuid, text, int) from public, anon, authenticated;
revoke all on function qualify_referral(uuid, int, int, int) from public, anon, authenticated;
revoke all on function take_referral_nox(uuid) from public, anon, authenticated;
revoke all on function use_referral_free_game(uuid) from public, anon, authenticated;
revoke all on function refund_referral_free_game(uuid) from public, anon, authenticated;
revoke all on function referral_summary(uuid) from public, anon, authenticated;
revoke all on function referral_stats() from public, anon, authenticated;
revoke all on table referral_codes, referrals, referral_rewards from anon, authenticated;
grant all on table referral_codes, referrals, referral_rewards to service_role;
grant execute on function referral_code_for(uuid, text) to service_role;
grant execute on function claim_referral(uuid, text, int) to service_role;
grant execute on function qualify_referral(uuid, int, int, int) to service_role;
grant execute on function take_referral_nox(uuid) to service_role;
grant execute on function use_referral_free_game(uuid) to service_role;
grant execute on function refund_referral_free_game(uuid) to service_role;
grant execute on function referral_summary(uuid) to service_role;
grant execute on function referral_stats() to service_role;
