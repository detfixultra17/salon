create extension if not exists pgcrypto;
create extension if not exists btree_gist;

create table if not exists public.booking_services (
  id text primary key,
  name text not null,
  category text not null,
  duration_minutes integer not null check (duration_minutes > 0),
  price_rsd integer not null check (price_rsd >= 0),
  old_price_rsd integer,
  featured boolean not null default false,
  active boolean not null default true
);

create table if not exists public.booking_requests (
  id uuid primary key default gen_random_uuid(),
  service_id text not null references public.booking_services(id),
  service_name text not null,
  service_duration_minutes integer not null,
  service_price_rsd integer not null,
  requested_date date not null,
  requested_time time not null,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  customer_name text not null,
  customer_phone text not null,
  customer_email text not null,
  note text not null default '',
  status text not null default 'pending'
    check (status in ('pending', 'confirmed', 'declined', 'cancelled')),
  created_at timestamptz not null default now(),
  constraint booking_requests_valid_range check (ends_at > starts_at),
  constraint booking_requests_no_overlaps
    exclude using gist (tstzrange(starts_at, ends_at, '[)') with &&)
    where (status in ('pending', 'confirmed'))
);

create index if not exists booking_requests_email_created_at_idx
  on public.booking_requests (customer_email, created_at desc);

alter table public.booking_services enable row level security;
alter table public.booking_requests enable row level security;

revoke all on public.booking_services from anon, authenticated;
revoke all on public.booking_requests from anon, authenticated;
grant select on public.booking_services to service_role;
grant all on public.booking_services to service_role;
grant all on public.booking_requests to service_role;

create or replace function public.get_available_slots(
  p_service_id text,
  p_date date
)
returns table (slot time)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_duration integer;
  v_closing_minute integer;
  v_today date := (now() at time zone 'Europe/Belgrade')::date;
begin
  if p_date < v_today or p_date > v_today + 21 then
    return;
  end if;

  if extract(isodow from p_date) = 1 then
    return;
  end if;

  select duration_minutes
    into v_duration
    from public.booking_services
    where id = p_service_id and active = true;

  if v_duration is null then
    return;
  end if;

  v_closing_minute := case when extract(isodow from p_date) = 7 then 17 * 60 else 20 * 60 end;

  return query
    select candidate.local_start::time
    from generate_series(
      p_date + time '10:00',
      p_date + time '10:00' + make_interval(mins => v_closing_minute - 10 * 60 - v_duration),
      interval '30 minutes'
    ) as candidate(local_start)
    where (candidate.local_start at time zone 'Europe/Belgrade') > now()
      and not exists (
        select 1
        from public.booking_requests request
        where request.status in ('pending', 'confirmed')
          and tstzrange(request.starts_at, request.ends_at, '[)')
            && tstzrange(
              candidate.local_start at time zone 'Europe/Belgrade',
              (candidate.local_start + make_interval(mins => v_duration)) at time zone 'Europe/Belgrade',
              '[)'
            )
      )
    order by candidate.local_start;
end;
$$;

create or replace function public.create_booking_request(
  p_service_id text,
  p_date date,
  p_time time,
  p_customer_name text,
  p_customer_phone text,
  p_customer_email text,
  p_note text
)
returns table (booking_id uuid, service_name text, duration_minutes integer, price_rsd integer)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_service public.booking_services%rowtype;
  v_start timestamptz;
  v_end timestamptz;
  v_booking_id uuid;
  v_today date := (now() at time zone 'Europe/Belgrade')::date;
  v_closing_minute integer;
begin
  if p_date < v_today or p_date > v_today + 21 then
    raise exception using errcode = '22023', message = 'Izaberite datum u naredne tri nedelje.';
  end if;

  if extract(isodow from p_date) = 1 then
    raise exception using errcode = '22023', message = 'Salon je ponedjeljkom zatvoren.';
  end if;

  select * into v_service
  from public.booking_services
  where id = p_service_id and active = true;

  if not found then
    raise exception using errcode = '22023', message = 'Izabrana usluga nije pronađena.';
  end if;

  v_closing_minute := case when extract(isodow from p_date) = 7 then 17 * 60 else 20 * 60 end;
  if p_time < time '10:00'
    or (extract(hour from p_time)::integer * 60 + extract(minute from p_time)::integer) % 30 <> 0
    or extract(hour from p_time)::integer * 60 + extract(minute from p_time)::integer + v_service.duration_minutes > v_closing_minute then
    raise exception using errcode = '22023', message = 'Izabrani termin je van radnog vremena.';
  end if;

  v_start := (p_date + p_time) at time zone 'Europe/Belgrade';
  v_end := v_start + make_interval(mins => v_service.duration_minutes);
  if v_start <= now() then
    raise exception using errcode = '22023', message = 'Izaberite budući termin.';
  end if;

  if exists (
    select 1 from public.booking_requests
    where customer_email = lower(trim(p_customer_email))
      and created_at > now() - interval '15 minutes'
  ) then
    raise exception using errcode = 'P0001', message = 'Već ste poslali zahtev. Sačekajte da salon odgovori.';
  end if;

  insert into public.booking_requests (
    service_id, service_name, service_duration_minutes, service_price_rsd,
    requested_date, requested_time, starts_at, ends_at,
    customer_name, customer_phone, customer_email, note
  )
  values (
    v_service.id, v_service.name, v_service.duration_minutes, v_service.price_rsd,
    p_date, p_time, v_start, v_end,
    trim(p_customer_name), trim(p_customer_phone), lower(trim(p_customer_email)), coalesce(trim(p_note), '')
  )
  returning id into v_booking_id;

  return query select v_booking_id, v_service.name, v_service.duration_minutes, v_service.price_rsd;
exception
  when exclusion_violation then
    raise exception using errcode = 'P0001', message = 'Ovaj termin je upravo zauzet. Izaberite drugi slobodan sat.';
end;
$$;

revoke all on function public.get_available_slots(text, date) from public, anon, authenticated;
revoke all on function public.create_booking_request(text, date, time, text, text, text, text) from public, anon, authenticated;
grant execute on function public.get_available_slots(text, date) to service_role;
grant execute on function public.create_booking_request(text, date, time, text, text, text, text) to service_role;
