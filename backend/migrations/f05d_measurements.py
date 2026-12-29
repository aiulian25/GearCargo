"""Clear legacy fuel measurements invalidated when electric labels became barriers.

This migration intentionally uses only the F05-B schema. No application ORM
or current efficiency formula is needed to discard stale derived values.
"""
from sqlalchemy import text


def reset_pending(connection):
    # A pending row resets the running quantity, whether full or partial.
    # A valid liquid full tank closes that window but cannot itself be
    # measured. Only later fills can measure from the new anchor. Group on
    # *preceding* anchors to include the closing row in the invalidation.
    affected = """
        WITH pending_cars AS (
            SELECT DISTINCT e.vehicle_id, e.user_id
            FROM entries e JOIN fuel_entries f ON f.id = e.id
            WHERE lower(trim(f.fuel_type)) = 'electric'
        ), fills AS (
            SELECT e.id, e.vehicle_id, e.user_id, e.date,
                   CASE WHEN lower(trim(f.fuel_type)) = 'electric' THEN 1 ELSE 0 END AS pending,
                   CASE WHEN f.fuel_efficiency IS NOT NULL OR f.trip_distance IS NOT NULL
                        THEN 1 ELSE 0 END AS cached,
                   count(CASE WHEN f.full_tank AND e.odometer BETWEEN 0 AND 2147483647
                              AND f.liters >= 0 AND lower(trim(coalesce(f.fuel_type, ''))) <> 'electric'
                              THEN 1 END) OVER (
                       PARTITION BY e.vehicle_id, e.user_id ORDER BY e.date, e.id
                       ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
                   ) AS anchor_group
            FROM pending_cars c JOIN entries e ON e.vehicle_id = c.vehicle_id AND e.user_id = c.user_id
            JOIN fuel_entries f ON f.id = e.id
        ), windows AS (
            SELECT id, cached, max(pending) OVER (
                PARTITION BY vehicle_id, user_id, anchor_group ORDER BY date, id
                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            ) AS invalid
            FROM fills
        )
        SELECT id FROM windows WHERE invalid = 1 AND cached = 1
    """
    connection.execute(text(f'UPDATE entries SET revision = revision + 1 WHERE id IN ({affected})'))
    connection.execute(text(f'''UPDATE fuel_entries SET trip_distance = NULL, fuel_efficiency = NULL
                                WHERE id IN ({affected})'''))
    connection.execute(text("""
        UPDATE vehicles SET avg_fuel_efficiency = NULL, cost_per_km = NULL,
                            health_score = NULL, health_computed_at = NULL, revision = revision + 1
        WHERE (avg_fuel_efficiency IS NOT NULL OR cost_per_km IS NOT NULL
               OR health_score IS NOT NULL OR health_computed_at IS NOT NULL)
          AND (id, user_id) IN (
              SELECT e.vehicle_id, e.user_id FROM entries e JOIN fuel_entries f ON f.id = e.id
              WHERE lower(trim(f.fuel_type)) = 'electric'
          )
    """))
