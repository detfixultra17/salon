alter table public.booking_requests
  add column if not exists salon_action_token_hash text,
  add column if not exists customer_cancel_token_hash text,
  add column if not exists calendar_event_id text,
  add column if not exists slot_freed_notified_at timestamptz,
  add column if not exists cancelled_by text check (cancelled_by in ('salon', 'customer'));

create unique index if not exists booking_requests_calendar_event_id_idx
  on public.booking_requests (calendar_event_id)
  where calendar_event_id is not null;

create or replace function public.create_booking_request_with_tokens(
  p_service_id text,
  p_date date,
  p_time time,
  p_customer_name text,
  p_customer_phone text,
  p_customer_email text,
  p_note text,
  p_salon_action_token_hash text,
  p_customer_cancel_token_hash text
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
    raise exception using errcode = '22023', message = 'Salon je ponedeljkom zatvoren.';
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

  if p_salon_action_token_hash !~ '^[a-f0-9]{64}$'
    or p_customer_cancel_token_hash !~ '^[a-f0-9]{64}$' then
    raise exception using errcode = '22023', message = 'Zahtev nije moguće verifikovati.';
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
    customer_name, customer_phone, customer_email, note,
    salon_action_token_hash, customer_cancel_token_hash
  )
  values (
    v_service.id, v_service.name, v_service.duration_minutes, v_service.price_rsd,
    p_date, p_time, v_start, v_end,
    trim(p_customer_name), trim(p_customer_phone), lower(trim(p_customer_email)), coalesce(trim(p_note), ''),
    p_salon_action_token_hash, p_customer_cancel_token_hash
  )
  returning id into v_booking_id;

  return query select v_booking_id, v_service.name, v_service.duration_minutes, v_service.price_rsd;
exception
  when exclusion_violation then
    raise exception using errcode = 'P0001', message = 'Ovaj termin je upravo zauzet. Izaberite drugi slobodan sat.';
end;
$$;

drop function if exists public.get_booking_action_details(text, text);

create function public.get_booking_action_details(
  p_token_hash text,
  p_actor text
)
returns table (
  booking_id uuid,
  status text,
  cancelled_by text,
  service_name text,
  service_duration_minutes integer,
  requested_date date,
  requested_time time,
  starts_at timestamptz,
  customer_name text,
  customer_phone text,
  customer_email text,
  calendar_event_id text,
  slot_freed_notified_at timestamptz
)
language sql
security definer
set search_path = public, pg_temp
as $$
  select
    request.id,
    request.status,
    request.cancelled_by,
    request.service_name,
    request.service_duration_minutes,
    request.requested_date,
    request.requested_time,
    request.starts_at,
    request.customer_name,
    request.customer_phone,
    request.customer_email,
    request.calendar_event_id,
    request.slot_freed_notified_at
  from public.booking_requests request
  where p_token_hash ~ '^[a-f0-9]{64}$'
    and (
      (p_actor = 'salon' and request.salon_action_token_hash = p_token_hash)
      or (p_actor = 'customer' and request.customer_cancel_token_hash = p_token_hash)
    );
$$;

drop function if exists public.apply_booking_email_action(text, text, text, text);

create function public.apply_booking_email_action(
  p_token_hash text,
  p_actor text,
  p_action text,
  p_calendar_event_id text default null
)
returns table (
  booking_id uuid,
  status text,
  cancelled_by text,
  service_name text,
  customer_name text,
  customer_phone text,
  customer_email text,
  requested_date date,
  requested_time time,
  starts_at timestamptz,
  calendar_event_id text,
  changed boolean
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_booking public.booking_requests%rowtype;
  v_changed boolean := false;
begin
  if p_token_hash !~ '^[a-f0-9]{64}$'
    or p_actor not in ('salon', 'customer')
    or p_action not in ('approve', 'decline', 'cancel') then
    raise exception using errcode = '22023', message = 'Link nije važeći.';
  end if;

  select * into v_booking
  from public.booking_requests request
  where (p_actor = 'salon' and request.salon_action_token_hash = p_token_hash)
     or (p_actor = 'customer' and request.customer_cancel_token_hash = p_token_hash)
  for update;

  if not found then
    raise exception using errcode = '22023', message = 'Link nije važeći ili je istekao.';
  end if;

  if p_action = 'approve' then
    if p_actor <> 'salon' then
      raise exception using errcode = '22023', message = 'Ova radnja nije dostupna.';
    end if;
    if v_booking.status = 'pending' then
      if v_booking.starts_at <= now() then
        raise exception using errcode = '22023', message = 'Termin je već počeo.';
      end if;
      if coalesce(p_calendar_event_id, '') !~ '^[a-f0-9]{64}$' then
        raise exception using errcode = '22023', message = 'Google Calendar događaj nije važeći.';
      end if;
      update public.booking_requests request
      set status = 'confirmed', calendar_event_id = p_calendar_event_id
      where request.id = v_booking.id
      returning * into v_booking;
      v_changed := true;
    elsif v_booking.status <> 'confirmed' then
      raise exception using errcode = 'P0001', message = 'Ovaj zahtev više ne može da se potvrdi.';
    end if;
  elsif p_action = 'decline' then
    if p_actor <> 'salon' or v_booking.status <> 'pending' then
      raise exception using errcode = 'P0001', message = 'Ovaj zahtev više ne može da se odbije.';
    end if;
    update public.booking_requests request
    set status = 'declined',
        salon_action_token_hash = null,
        customer_cancel_token_hash = null
    where request.id = v_booking.id
    returning * into v_booking;
    v_changed := true;
  elsif v_booking.status in ('pending', 'confirmed') then
    if p_actor = 'customer' and v_booking.starts_at <= now() + interval '3 hours' then
      raise exception using errcode = '22023', message = 'Otkazivanje je moguće najkasnije 3 sata pre termina.';
    end if;
    if v_booking.starts_at <= now() then
      raise exception using errcode = '22023', message = 'Termin je već počeo.';
    end if;
    update public.booking_requests request
    set status = 'cancelled',
        cancelled_by = p_actor
    where request.id = v_booking.id
    returning * into v_booking;
    v_changed := true;
  elsif v_booking.status <> 'cancelled' then
    raise exception using errcode = 'P0001', message = 'Ovaj termin više ne može da se otkaže.';
  end if;

  return query select
    v_booking.id,
    v_booking.status,
    v_booking.cancelled_by,
    v_booking.service_name,
    v_booking.customer_name,
    v_booking.customer_phone,
    v_booking.customer_email,
    v_booking.requested_date,
    v_booking.requested_time,
    v_booking.starts_at,
    v_booking.calendar_event_id,
    v_changed;
end;
$$;

revoke all on function public.create_booking_request_with_tokens(text, date, time, text, text, text, text, text, text) from public, anon, authenticated;
revoke all on function public.get_booking_action_details(text, text) from public, anon, authenticated;
revoke all on function public.apply_booking_email_action(text, text, text, text) from public, anon, authenticated;
grant execute on function public.create_booking_request_with_tokens(text, date, time, text, text, text, text, text, text) to service_role;
grant execute on function public.get_booking_action_details(text, text) to service_role;
grant execute on function public.apply_booking_email_action(text, text, text, text) to service_role;
