-- Farcaster Mini App notification tokens: one per player (fid) per
-- Farcaster client (app_fid). Saved when a player turns notifications on,
-- deleted when they turn them off or remove the app. Only the server
-- (service key) touches this table.

create table miniapp_notification_tokens (
  fid         bigint not null,
  app_fid     bigint not null,
  url         text   not null,   -- where the client accepts notifications
  token       text   not null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  primary key (fid, app_fid)
);
create index miniapp_notification_tokens_token on miniapp_notification_tokens(token);
alter table miniapp_notification_tokens enable row level security;   -- no public policies
