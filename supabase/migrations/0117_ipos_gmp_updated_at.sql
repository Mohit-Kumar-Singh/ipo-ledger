-- When each IPO's GMP was last changed, so the app can label an old figure.
-- ipoji stopped publishing GMP on 16 Dec 2026, leaving saved values frozen.
-- A trigger (not the writers) sets it, so the sync, the edit form and the
-- paste import are all covered. Rows saved before this stay null = old.
alter table public.ipos add column if not exists gmp_updated_at timestamptz;

create or replace function public.set_ipo_gmp_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- Only a real change counts: saving the edit form to fix a date must not
  -- make an old GMP look new.
  if tg_op = 'INSERT' or new.gmp_notes is distinct from old.gmp_notes then
    new.gmp_updated_at := case when new.gmp_notes is null then null else now() end;
  end if;
  return new;
end;
$$;

drop trigger if exists ipos_set_gmp_updated_at on public.ipos;
create trigger ipos_set_gmp_updated_at
  before insert or update on public.ipos
  for each row execute function public.set_ipo_gmp_updated_at();
