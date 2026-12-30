-- fkeil: the days a UPS parcel's "Klingel an" push was sent for (src/server/upsBell.ts), one a day.
create table if not exists public.ups_bell_notices (
  package_id uuid not null references public.packages(id) on delete cascade,
  day date not null,
  sent_at timestamptz not null default now(),
  primary key (package_id, day)
);
alter table public.ups_bell_notices enable row level security;
revoke all on public.ups_bell_notices from public, anon, authenticated;
grant select, insert, update, delete on public.ups_bell_notices to service_role;
notify pgrst, 'reload schema';

insert into public.applied_migrations (name) values ('20261230100000_fkeil_ups_bell_notices') on conflict do nothing;
