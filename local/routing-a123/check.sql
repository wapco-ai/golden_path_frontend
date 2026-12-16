-- Run only against gp_db golden_path after install.sql.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL jit=off;
DO $$
DECLARE
 o geometry := ST_Transform(ST_SetSRID(ST_Point(59.61513906187,36.289006778588),4326),32640);
 d geometry := ST_Transform(ST_SetSRID(ST_Point(59.61256273,36.289251892),4326),32640);
 z smallint := 0;
 a record;
BEGIN
 IF EXISTS (SELECT 1 FROM routing_geometry_cache.surface s CROSS JOIN LATERAL
   gp_a123.prepare(now(),'male','walk',s.floor,z,ST_PointOnSurface(s.area),d) check_cache)
 THEN RAISE EXCEPTION 'Special surface should use legacy flow'; END IF;
 SELECT * INTO STRICT a FROM gp_a123.prepare(now(),'male','walk',z,z,o,d);
 IF a.origin_id IS NOT NULL OR a.destination_id IS DISTINCT FROM 1001362 THEN
   RAISE EXCEPTION 'Unexpected endpoint classification for 44'; END IF;
 IF EXISTS(SELECT 1 FROM gp_a123.prepare(now(),'female','wheelchair',z,z,d,o))
 THEN RAISE EXCEPTION 'Reentrant call reused a different context'; END IF;
 IF EXISTS(SELECT 1 FROM public.fn_allowed_areas(now(),'male','walk',z) old
   FULL JOIN pg_temp.gp_a123_areas fresh ON old.id=fresh.id
   WHERE COALESCE(old.is_allowed,false) IS DISTINCT FROM (fresh.id IS NOT NULL))
 THEN RAISE EXCEPTION 'Area permission mismatch'; END IF;
END $$;
ROLLBACK;
SELECT current_setting('jit') AS restored_jit, to_regclass('pg_temp.gp_a123_areas') IS NULL AS cleared;
