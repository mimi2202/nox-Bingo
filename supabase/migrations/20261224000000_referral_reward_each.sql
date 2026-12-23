-- Referral rewards per friend: every friend who signs up through a
-- player's link and plays a paid game earns the player one reward, for
-- their first p_max_rewarded friends only.
create function qualify_referral_each(p_referred uuid, p_nox int, p_free_games int, p_max_rewarded int) returns json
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
  -- take the last reward.
  select rewards_granted into v_granted from referral_rewards where user_id = v_referrer for update;
  select count(*) into v_qualified from referrals where referrer_user_id = v_referrer and qualified_at is not null;
  v_due := greatest(0, least(v_qualified, greatest(p_max_rewarded, 0)) - v_granted);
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

revoke all on function qualify_referral_each(uuid, int, int, int) from public, anon, authenticated;
grant execute on function qualify_referral_each(uuid, int, int, int) to service_role;
