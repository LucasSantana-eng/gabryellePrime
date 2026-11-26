begin;

lock table public.usuarios, public.app_state in share row exclusive mode;

alter table public.usuarios alter column pin drop not null;
alter table public.usuarios add column if not exists delivery_driver_id text;
create unique index if not exists usuarios_delivery_driver_id_key
    on public.usuarios (delivery_driver_id);

do $$
begin
    if exists (
        select 1
        from public.app_state s
        cross join lateral jsonb_array_elements(coalesce(s.data->'deliveryDrivers', '[]'::jsonb)) d
        where s.id = 'gp_state'
          and (coalesce(btrim(d->>'id'), '') = ''
            or coalesce(btrim(d->>'name'), '') = ''
            or jsonb_typeof(d->'active') is distinct from 'boolean')
    ) then
        raise exception 'Cadastro de entregador invalido no estado compartilhado.';
    end if;
    if exists (
        select d->>'id'
        from public.app_state s
        cross join lateral jsonb_array_elements(coalesce(s.data->'deliveryDrivers', '[]'::jsonb)) d
        where s.id = 'gp_state'
        group by d->>'id' having count(*) > 1
    ) then
        raise exception 'Identificadores de entregadores duplicados no estado compartilhado.';
    end if;
end $$;

with legacy as (
    select d->>'id' as driver_id, d->>'name' as name, (d->>'active')::boolean as active
    from public.app_state s
    cross join lateral jsonb_array_elements(coalesce(s.data->'deliveryDrivers', '[]'::jsonb)) d
    where s.id = 'gp_state'
), pending as (
    select legacy.*, row_number() over (order by driver_id) as row_num
    from legacy
    where not exists (
        select 1 from public.usuarios u where u.delivery_driver_id = legacy.driver_id
    )
)
insert into public.usuarios (id, name, role, pin, active, delivery_driver_id)
select (select coalesce(max(id), 0) from public.usuarios) + row_num,
       name, 'ENTREGADOR', null, active, driver_id
from pending;

alter table public.usuarios drop constraint if exists usuarios_delivery_driver_no_pin;
alter table public.usuarios add constraint usuarios_delivery_driver_no_pin
    check (role <> 'ENTREGADOR' or (pin is null and nullif(btrim(delivery_driver_id), '') is not null));

commit;
