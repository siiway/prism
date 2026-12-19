-- Redact historical IP addresses stored before write-time redaction was
-- introduced. Matches `redactIp` in `app/src/shared/ip.ts`:
--   * IPv4:            `203.0.113.7`             -> `203.0.*`
--   * IPv4-mapped v6:  `::ffff:203.0.113.7`      -> `::ffff:203.0.*`
--   * IPv6:            `2001:0db8:85a3::1`       -> `2001:db8:*`
--                      `2001::1`                 -> `2001:0:*`
--                      `::1`                     -> `0:0:*`
--
-- Also collapses duplicate `session_ips` rows that share a redacted prefix
-- (keeping earliest `first_seen`, latest `last_seen`, and the most recent
-- non-null `geo`), and redacts `ip`, `ip_address`, and `operator_ip` fields in
-- JSON metadata across `login_errors`, `audit_events`, and legacy `audit_log`.

-- 1. sessions.ip_address
WITH cleaned AS (
  SELECT id,
         CASE
           WHEN trim(ip_address) LIKE '[%]%'
             THEN substr(trim(ip_address), 2, instr(trim(ip_address), ']') - 2)
           ELSE trim(ip_address)
         END AS base
    FROM sessions
   WHERE ip_address IS NOT NULL AND trim(ip_address) != ''
),
norm AS (
  SELECT id,
         CASE
           WHEN instr(base, ',') > 0 THEN trim(substr(base, 1, instr(base, ',') - 1))
           ELSE base
         END AS single
    FROM cleaned
),
stripped AS (
  SELECT id,
         CASE
           WHEN instr(single, ':') > 0 AND instr(single, '%') > 0
             THEN substr(single, 1, instr(single, '%') - 1)
           ELSE single
         END AS v
    FROM norm
),
redacted AS (
  SELECT id,
         CASE
           WHEN (lower(v) LIKE '::ffff:%.%.%.%' OR lower(v) LIKE '0:%:ffff:%.%.%.%')
             THEN '::ffff:' || substr(
                    substr(v, instr(lower(v), 'ffff:') + 5),
                    1,
                    instr(substr(v, instr(lower(v), 'ffff:') + 5), '.')
                      + instr(substr(substr(v, instr(lower(v), 'ffff:') + 5), instr(substr(v, instr(lower(v), 'ffff:') + 5), '.') + 1), '.')
                  ) || '*'
           WHEN (lower(v) LIKE '::ffff:%.%.*' OR lower(v) LIKE '0:%:ffff:%.%.*')
             THEN '::ffff:' || substr(v, instr(lower(v), 'ffff:') + 5)
           WHEN (instr(v, ':') = 0 OR (v LIKE '%.%.%.%:%' AND instr(v, ':') > instr(v, '.'))) AND v LIKE '%.%.%.%'
             THEN substr(v, 1, instr(v, '.') + instr(substr(v, instr(v, '.') + 1), '.')) || '*'
           WHEN v LIKE '::%'
             THEN '0:0:*'
           WHEN instr(v, ':') > 0 AND instr(v, '::') = instr(v, ':')
             THEN COALESCE(NULLIF(ltrim(lower(substr(v, 1, instr(v, ':') - 1)), '0'), ''), '0') || ':0:*'
           WHEN instr(v, ':') > 0
             THEN COALESCE(NULLIF(ltrim(lower(substr(v, 1, instr(v, ':') - 1)), '0'), ''), '0')
               || ':'
               || COALESCE(
                    NULLIF(
                      ltrim(
                        lower(
                          CASE
                            WHEN instr(substr(v, instr(v, ':') + 1), ':') > 0
                              THEN substr(substr(v, instr(v, ':') + 1), 1, instr(substr(v, instr(v, ':') + 1), ':') - 1)
                            ELSE substr(v, instr(v, ':') + 1)
                          END
                        ),
                        '0'
                      ),
                      ''
                    ),
                    '0'
                  )
               || ':*'
           ELSE v
         END AS ip
    FROM stripped
)
UPDATE sessions
   SET ip_address = (SELECT r.ip FROM redacted r WHERE r.id = sessions.id)
 WHERE id IN (SELECT id FROM redacted);

-- 2. session_ips (rebuild to collapse duplicate `(session_id, redacted_ip)` rows)
CREATE TABLE session_ips_redacted (
  session_id TEXT NOT NULL,
  ip_address TEXT NOT NULL,
  geo TEXT,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  PRIMARY KEY (session_id, ip_address),
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

WITH cleaned AS (
  SELECT session_id, geo, first_seen, last_seen,
         CASE
           WHEN trim(ip_address) LIKE '[%]%'
             THEN substr(trim(ip_address), 2, instr(trim(ip_address), ']') - 2)
           ELSE trim(ip_address)
         END AS base
    FROM session_ips
),
norm AS (
  SELECT session_id, geo, first_seen, last_seen,
         CASE
           WHEN instr(base, ',') > 0 THEN trim(substr(base, 1, instr(base, ',') - 1))
           ELSE base
         END AS single
    FROM cleaned
),
stripped AS (
  SELECT session_id, geo, first_seen, last_seen,
         CASE
           WHEN instr(single, ':') > 0 AND instr(single, '%') > 0
             THEN substr(single, 1, instr(single, '%') - 1)
           ELSE single
         END AS v
    FROM norm
),
redacted AS (
  SELECT session_id, geo, first_seen, last_seen,
         CASE
           WHEN (lower(v) LIKE '::ffff:%.%.%.%' OR lower(v) LIKE '0:%:ffff:%.%.%.%')
             THEN '::ffff:' || substr(
                    substr(v, instr(lower(v), 'ffff:') + 5),
                    1,
                    instr(substr(v, instr(lower(v), 'ffff:') + 5), '.')
                      + instr(substr(substr(v, instr(lower(v), 'ffff:') + 5), instr(substr(v, instr(lower(v), 'ffff:') + 5), '.') + 1), '.')
                  ) || '*'
           WHEN (lower(v) LIKE '::ffff:%.%.*' OR lower(v) LIKE '0:%:ffff:%.%.*')
             THEN '::ffff:' || substr(v, instr(lower(v), 'ffff:') + 5)
           WHEN (instr(v, ':') = 0 OR (v LIKE '%.%.%.%:%' AND instr(v, ':') > instr(v, '.'))) AND v LIKE '%.%.%.%'
             THEN substr(v, 1, instr(v, '.') + instr(substr(v, instr(v, '.') + 1), '.')) || '*'
           WHEN v LIKE '::%'
             THEN '0:0:*'
           WHEN instr(v, ':') > 0 AND instr(v, '::') = instr(v, ':')
             THEN COALESCE(NULLIF(ltrim(lower(substr(v, 1, instr(v, ':') - 1)), '0'), ''), '0') || ':0:*'
           WHEN instr(v, ':') > 0
             THEN COALESCE(NULLIF(ltrim(lower(substr(v, 1, instr(v, ':') - 1)), '0'), ''), '0')
               || ':'
               || COALESCE(
                    NULLIF(
                      ltrim(
                        lower(
                          CASE
                            WHEN instr(substr(v, instr(v, ':') + 1), ':') > 0
                              THEN substr(substr(v, instr(v, ':') + 1), 1, instr(substr(v, instr(v, ':') + 1), ':') - 1)
                            ELSE substr(v, instr(v, ':') + 1)
                          END
                        ),
                        '0'
                      ),
                      ''
                    ),
                    '0'
                  )
               || ':*'
           ELSE v
         END AS ip
    FROM stripped
),
ranked AS (
  SELECT session_id, ip, geo, first_seen, last_seen,
         ROW_NUMBER() OVER (
           PARTITION BY session_id, ip
           ORDER BY (geo IS NOT NULL) DESC, last_seen DESC
         ) AS geo_rank
    FROM redacted
)
INSERT INTO session_ips_redacted (session_id, ip_address, geo, first_seen, last_seen)
SELECT session_id,
       ip,
       MAX(CASE WHEN geo_rank = 1 THEN geo END),
       MIN(first_seen),
       MAX(last_seen)
  FROM ranked
 GROUP BY session_id, ip;

DROP TABLE session_ips;
ALTER TABLE session_ips_redacted RENAME TO session_ips;
CREATE INDEX IF NOT EXISTS idx_session_ips_session ON session_ips(session_id, last_seen DESC);

-- 3. login_errors.ip_address and metadata
WITH cleaned AS (
  SELECT id,
         CASE
           WHEN trim(ip_address) LIKE '[%]%'
             THEN substr(trim(ip_address), 2, instr(trim(ip_address), ']') - 2)
           ELSE trim(ip_address)
         END AS base
    FROM login_errors
   WHERE ip_address IS NOT NULL AND trim(ip_address) != ''
),
norm AS (
  SELECT id,
         CASE
           WHEN instr(base, ',') > 0 THEN trim(substr(base, 1, instr(base, ',') - 1))
           ELSE base
         END AS single
    FROM cleaned
),
stripped AS (
  SELECT id,
         CASE
           WHEN instr(single, ':') > 0 AND instr(single, '%') > 0
             THEN substr(single, 1, instr(single, '%') - 1)
           ELSE single
         END AS v
    FROM norm
),
redacted AS (
  SELECT id,
         CASE
           WHEN (lower(v) LIKE '::ffff:%.%.%.%' OR lower(v) LIKE '0:%:ffff:%.%.%.%')
             THEN '::ffff:' || substr(
                    substr(v, instr(lower(v), 'ffff:') + 5),
                    1,
                    instr(substr(v, instr(lower(v), 'ffff:') + 5), '.')
                      + instr(substr(substr(v, instr(lower(v), 'ffff:') + 5), instr(substr(v, instr(lower(v), 'ffff:') + 5), '.') + 1), '.')
                  ) || '*'
           WHEN (lower(v) LIKE '::ffff:%.%.*' OR lower(v) LIKE '0:%:ffff:%.%.*')
             THEN '::ffff:' || substr(v, instr(lower(v), 'ffff:') + 5)
           WHEN (instr(v, ':') = 0 OR (v LIKE '%.%.%.%:%' AND instr(v, ':') > instr(v, '.'))) AND v LIKE '%.%.%.%'
             THEN substr(v, 1, instr(v, '.') + instr(substr(v, instr(v, '.') + 1), '.')) || '*'
           WHEN v LIKE '::%'
             THEN '0:0:*'
           WHEN instr(v, ':') > 0 AND instr(v, '::') = instr(v, ':')
             THEN COALESCE(NULLIF(ltrim(lower(substr(v, 1, instr(v, ':') - 1)), '0'), ''), '0') || ':0:*'
           WHEN instr(v, ':') > 0
             THEN COALESCE(NULLIF(ltrim(lower(substr(v, 1, instr(v, ':') - 1)), '0'), ''), '0')
               || ':'
               || COALESCE(
                    NULLIF(
                      ltrim(
                        lower(
                          CASE
                            WHEN instr(substr(v, instr(v, ':') + 1), ':') > 0
                              THEN substr(substr(v, instr(v, ':') + 1), 1, instr(substr(v, instr(v, ':') + 1), ':') - 1)
                            ELSE substr(v, instr(v, ':') + 1)
                          END
                        ),
                        '0'
                      ),
                      ''
                    ),
                    '0'
                  )
               || ':*'
           ELSE v
         END AS ip
    FROM stripped
)
UPDATE login_errors
   SET ip_address = (SELECT r.ip FROM redacted r WHERE r.id = login_errors.id)
 WHERE id IN (SELECT id FROM redacted);

WITH keys(k) AS (
  VALUES ('ip'), ('ip_address'), ('operator_ip')
),
cleaned AS (
  SELECT t.id, keys.k,
         CASE
           WHEN trim(json_extract(t.metadata, '$.' || keys.k)) LIKE '[%]%'
             THEN substr(trim(json_extract(t.metadata, '$.' || keys.k)), 2, instr(trim(json_extract(t.metadata, '$.' || keys.k)), ']') - 2)
           ELSE trim(json_extract(t.metadata, '$.' || keys.k))
         END AS base
    FROM login_errors t
    JOIN keys
   WHERE (t.metadata LIKE '%"ip"%' OR t.metadata LIKE '%"ip_address"%' OR t.metadata LIKE '%"operator_ip"%')
     AND json_valid(t.metadata)
     AND json_type(t.metadata, '$.' || keys.k) = 'text'
     AND trim(json_extract(t.metadata, '$.' || keys.k)) != ''
),
norm AS (
  SELECT id, k,
         CASE
           WHEN instr(base, ',') > 0 THEN trim(substr(base, 1, instr(base, ',') - 1))
           ELSE base
         END AS single
    FROM cleaned
),
stripped AS (
  SELECT id, k,
         CASE
           WHEN instr(single, ':') > 0 AND instr(single, '%') > 0
             THEN substr(single, 1, instr(single, '%') - 1)
           ELSE single
         END AS v
    FROM norm
),
redacted AS (
  SELECT id, k,
         CASE
           WHEN (lower(v) LIKE '::ffff:%.%.%.%' OR lower(v) LIKE '0:%:ffff:%.%.%.%')
             THEN '::ffff:' || substr(
                    substr(v, instr(lower(v), 'ffff:') + 5),
                    1,
                    instr(substr(v, instr(lower(v), 'ffff:') + 5), '.')
                      + instr(substr(substr(v, instr(lower(v), 'ffff:') + 5), instr(substr(v, instr(lower(v), 'ffff:') + 5), '.') + 1), '.')
                  ) || '*'
           WHEN (lower(v) LIKE '::ffff:%.%.*' OR lower(v) LIKE '0:%:ffff:%.%.*')
             THEN '::ffff:' || substr(v, instr(lower(v), 'ffff:') + 5)
           WHEN (instr(v, ':') = 0 OR (v LIKE '%.%.%.%:%' AND instr(v, ':') > instr(v, '.'))) AND v LIKE '%.%.%.%'
             THEN substr(v, 1, instr(v, '.') + instr(substr(v, instr(v, '.') + 1), '.')) || '*'
           WHEN v LIKE '::%'
             THEN '0:0:*'
           WHEN instr(v, ':') > 0 AND instr(v, '::') = instr(v, ':')
             THEN COALESCE(NULLIF(ltrim(lower(substr(v, 1, instr(v, ':') - 1)), '0'), ''), '0') || ':0:*'
           WHEN instr(v, ':') > 0
             THEN COALESCE(NULLIF(ltrim(lower(substr(v, 1, instr(v, ':') - 1)), '0'), ''), '0')
               || ':'
               || COALESCE(NULLIF(ltrim(lower(CASE WHEN instr(substr(v, instr(v, ':') + 1), ':') > 0 THEN substr(substr(v, instr(v, ':') + 1), 1, instr(substr(v, instr(v, ':') + 1), ':') - 1) ELSE substr(v, instr(v, ':') + 1) END), '0'), ''), '0')
               || ':*'
           ELSE v
         END AS ip
    FROM stripped
)
UPDATE login_errors
   SET metadata = json_patch(
         metadata,
         (SELECT json_group_object(r.k, r.ip) FROM redacted r WHERE r.id = login_errors.id)
       )
 WHERE id IN (SELECT id FROM redacted);

-- 4. audit_events.ip and metadata
WITH cleaned AS (
  SELECT id,
         CASE
           WHEN trim(ip) LIKE '[%]%'
             THEN substr(trim(ip), 2, instr(trim(ip), ']') - 2)
           ELSE trim(ip)
         END AS base
    FROM audit_events
   WHERE ip IS NOT NULL AND trim(ip) != ''
),
norm AS (
  SELECT id,
         CASE
           WHEN instr(base, ',') > 0 THEN trim(substr(base, 1, instr(base, ',') - 1))
           ELSE base
         END AS single
    FROM cleaned
),
stripped AS (
  SELECT id,
         CASE
           WHEN instr(single, ':') > 0 AND instr(single, '%') > 0
             THEN substr(single, 1, instr(single, '%') - 1)
           ELSE single
         END AS v
    FROM norm
),
redacted AS (
  SELECT id,
         CASE
           WHEN (lower(v) LIKE '::ffff:%.%.%.%' OR lower(v) LIKE '0:%:ffff:%.%.%.%')
             THEN '::ffff:' || substr(
                    substr(v, instr(lower(v), 'ffff:') + 5),
                    1,
                    instr(substr(v, instr(lower(v), 'ffff:') + 5), '.')
                      + instr(substr(substr(v, instr(lower(v), 'ffff:') + 5), instr(substr(v, instr(lower(v), 'ffff:') + 5), '.') + 1), '.')
                  ) || '*'
           WHEN (lower(v) LIKE '::ffff:%.%.*' OR lower(v) LIKE '0:%:ffff:%.%.*')
             THEN '::ffff:' || substr(v, instr(lower(v), 'ffff:') + 5)
           WHEN (instr(v, ':') = 0 OR (v LIKE '%.%.%.%:%' AND instr(v, ':') > instr(v, '.'))) AND v LIKE '%.%.%.%'
             THEN substr(v, 1, instr(v, '.') + instr(substr(v, instr(v, '.') + 1), '.')) || '*'
           WHEN v LIKE '::%'
             THEN '0:0:*'
           WHEN instr(v, ':') > 0 AND instr(v, '::') = instr(v, ':')
             THEN COALESCE(NULLIF(ltrim(lower(substr(v, 1, instr(v, ':') - 1)), '0'), ''), '0') || ':0:*'
           WHEN instr(v, ':') > 0
             THEN COALESCE(NULLIF(ltrim(lower(substr(v, 1, instr(v, ':') - 1)), '0'), ''), '0')
               || ':'
               || COALESCE(
                    NULLIF(
                      ltrim(
                        lower(
                          CASE
                            WHEN instr(substr(v, instr(v, ':') + 1), ':') > 0
                              THEN substr(substr(v, instr(v, ':') + 1), 1, instr(substr(v, instr(v, ':') + 1), ':') - 1)
                            ELSE substr(v, instr(v, ':') + 1)
                          END
                        ),
                        '0'
                      ),
                      ''
                    ),
                    '0'
                  )
               || ':*'
           ELSE v
         END AS ip
    FROM stripped
)
UPDATE audit_events
   SET ip = (SELECT r.ip FROM redacted r WHERE r.id = audit_events.id)
 WHERE id IN (SELECT id FROM redacted);

WITH keys(k) AS (
  VALUES ('ip'), ('ip_address'), ('operator_ip')
),
cleaned AS (
  SELECT t.id, keys.k,
         CASE
           WHEN trim(json_extract(t.metadata, '$.' || keys.k)) LIKE '[%]%'
             THEN substr(trim(json_extract(t.metadata, '$.' || keys.k)), 2, instr(trim(json_extract(t.metadata, '$.' || keys.k)), ']') - 2)
           ELSE trim(json_extract(t.metadata, '$.' || keys.k))
         END AS base
    FROM audit_events t
    JOIN keys
   WHERE (t.metadata LIKE '%"ip"%' OR t.metadata LIKE '%"ip_address"%' OR t.metadata LIKE '%"operator_ip"%')
     AND json_valid(t.metadata)
     AND json_type(t.metadata, '$.' || keys.k) = 'text'
     AND trim(json_extract(t.metadata, '$.' || keys.k)) != ''
),
norm AS (
  SELECT id, k,
         CASE
           WHEN instr(base, ',') > 0 THEN trim(substr(base, 1, instr(base, ',') - 1))
           ELSE base
         END AS single
    FROM cleaned
),
stripped AS (
  SELECT id, k,
         CASE
           WHEN instr(single, ':') > 0 AND instr(single, '%') > 0
             THEN substr(single, 1, instr(single, '%') - 1)
           ELSE single
         END AS v
    FROM norm
),
redacted AS (
  SELECT id, k,
         CASE
           WHEN (lower(v) LIKE '::ffff:%.%.%.%' OR lower(v) LIKE '0:%:ffff:%.%.%.%')
             THEN '::ffff:' || substr(
                    substr(v, instr(lower(v), 'ffff:') + 5),
                    1,
                    instr(substr(v, instr(lower(v), 'ffff:') + 5), '.')
                      + instr(substr(substr(v, instr(lower(v), 'ffff:') + 5), instr(substr(v, instr(lower(v), 'ffff:') + 5), '.') + 1), '.')
                  ) || '*'
           WHEN (lower(v) LIKE '::ffff:%.%.*' OR lower(v) LIKE '0:%:ffff:%.%.*')
             THEN '::ffff:' || substr(v, instr(lower(v), 'ffff:') + 5)
           WHEN (instr(v, ':') = 0 OR (v LIKE '%.%.%.%:%' AND instr(v, ':') > instr(v, '.'))) AND v LIKE '%.%.%.%'
             THEN substr(v, 1, instr(v, '.') + instr(substr(v, instr(v, '.') + 1), '.')) || '*'
           WHEN v LIKE '::%'
             THEN '0:0:*'
           WHEN instr(v, ':') > 0 AND instr(v, '::') = instr(v, ':')
             THEN COALESCE(NULLIF(ltrim(lower(substr(v, 1, instr(v, ':') - 1)), '0'), ''), '0') || ':0:*'
           WHEN instr(v, ':') > 0
             THEN COALESCE(NULLIF(ltrim(lower(substr(v, 1, instr(v, ':') - 1)), '0'), ''), '0')
               || ':'
               || COALESCE(NULLIF(ltrim(lower(CASE WHEN instr(substr(v, instr(v, ':') + 1), ':') > 0 THEN substr(substr(v, instr(v, ':') + 1), 1, instr(substr(v, instr(v, ':') + 1), ':') - 1) ELSE substr(v, instr(v, ':') + 1) END), '0'), ''), '0')
               || ':*'
           ELSE v
         END AS ip
    FROM stripped
)
UPDATE audit_events
   SET metadata = json_patch(
         metadata,
         (SELECT json_group_object(r.k, r.ip) FROM redacted r WHERE r.id = audit_events.id)
       )
 WHERE id IN (SELECT id FROM redacted);

-- 5. Legacy audit_log.ip_address and metadata
WITH cleaned AS (
  SELECT id,
         CASE
           WHEN trim(ip_address) LIKE '[%]%'
             THEN substr(trim(ip_address), 2, instr(trim(ip_address), ']') - 2)
           ELSE trim(ip_address)
         END AS base
    FROM audit_log
   WHERE ip_address IS NOT NULL AND trim(ip_address) != ''
),
norm AS (
  SELECT id,
         CASE
           WHEN instr(base, ',') > 0 THEN trim(substr(base, 1, instr(base, ',') - 1))
           ELSE base
         END AS single
    FROM cleaned
),
stripped AS (
  SELECT id,
         CASE
           WHEN instr(single, ':') > 0 AND instr(single, '%') > 0
             THEN substr(single, 1, instr(single, '%') - 1)
           ELSE single
         END AS v
    FROM norm
),
redacted AS (
  SELECT id,
         CASE
           WHEN (lower(v) LIKE '::ffff:%.%.%.%' OR lower(v) LIKE '0:%:ffff:%.%.%.%')
             THEN '::ffff:' || substr(
                    substr(v, instr(lower(v), 'ffff:') + 5),
                    1,
                    instr(substr(v, instr(lower(v), 'ffff:') + 5), '.')
                      + instr(substr(substr(v, instr(lower(v), 'ffff:') + 5), instr(substr(v, instr(lower(v), 'ffff:') + 5), '.') + 1), '.')
                  ) || '*'
           WHEN (lower(v) LIKE '::ffff:%.%.*' OR lower(v) LIKE '0:%:ffff:%.%.*')
             THEN '::ffff:' || substr(v, instr(lower(v), 'ffff:') + 5)
           WHEN (instr(v, ':') = 0 OR (v LIKE '%.%.%.%:%' AND instr(v, ':') > instr(v, '.'))) AND v LIKE '%.%.%.%'
             THEN substr(v, 1, instr(v, '.') + instr(substr(v, instr(v, '.') + 1), '.')) || '*'
           WHEN v LIKE '::%'
             THEN '0:0:*'
           WHEN instr(v, ':') > 0 AND instr(v, '::') = instr(v, ':')
             THEN COALESCE(NULLIF(ltrim(lower(substr(v, 1, instr(v, ':') - 1)), '0'), ''), '0') || ':0:*'
           WHEN instr(v, ':') > 0
             THEN COALESCE(NULLIF(ltrim(lower(substr(v, 1, instr(v, ':') - 1)), '0'), ''), '0')
               || ':'
               || COALESCE(
                    NULLIF(
                      ltrim(
                        lower(
                          CASE
                            WHEN instr(substr(v, instr(v, ':') + 1), ':') > 0
                              THEN substr(substr(v, instr(v, ':') + 1), 1, instr(substr(v, instr(v, ':') + 1), ':') - 1)
                            ELSE substr(v, instr(v, ':') + 1)
                          END
                        ),
                        '0'
                      ),
                      ''
                    ),
                    '0'
                  )
               || ':*'
           ELSE v
         END AS ip
    FROM stripped
)
UPDATE audit_log
   SET ip_address = (SELECT r.ip FROM redacted r WHERE r.id = audit_log.id)
 WHERE id IN (SELECT id FROM redacted);

WITH keys(k) AS (
  VALUES ('ip'), ('ip_address'), ('operator_ip')
),
cleaned AS (
  SELECT t.id, keys.k,
         CASE
           WHEN trim(json_extract(t.metadata, '$.' || keys.k)) LIKE '[%]%'
             THEN substr(trim(json_extract(t.metadata, '$.' || keys.k)), 2, instr(trim(json_extract(t.metadata, '$.' || keys.k)), ']') - 2)
           ELSE trim(json_extract(t.metadata, '$.' || keys.k))
         END AS base
    FROM audit_log t
    JOIN keys
   WHERE (t.metadata LIKE '%"ip"%' OR t.metadata LIKE '%"ip_address"%' OR t.metadata LIKE '%"operator_ip"%')
     AND json_valid(t.metadata)
     AND json_type(t.metadata, '$.' || keys.k) = 'text'
     AND trim(json_extract(t.metadata, '$.' || keys.k)) != ''
),
norm AS (
  SELECT id, k,
         CASE
           WHEN instr(base, ',') > 0 THEN trim(substr(base, 1, instr(base, ',') - 1))
           ELSE base
         END AS single
    FROM cleaned
),
stripped AS (
  SELECT id, k,
         CASE
           WHEN instr(single, ':') > 0 AND instr(single, '%') > 0
             THEN substr(single, 1, instr(single, '%') - 1)
           ELSE single
         END AS v
    FROM norm
),
redacted AS (
  SELECT id, k,
         CASE
           WHEN (lower(v) LIKE '::ffff:%.%.%.%' OR lower(v) LIKE '0:%:ffff:%.%.%.%')
             THEN '::ffff:' || substr(
                    substr(v, instr(lower(v), 'ffff:') + 5),
                    1,
                    instr(substr(v, instr(lower(v), 'ffff:') + 5), '.')
                      + instr(substr(substr(v, instr(lower(v), 'ffff:') + 5), instr(substr(v, instr(lower(v), 'ffff:') + 5), '.') + 1), '.')
                  ) || '*'
           WHEN (lower(v) LIKE '::ffff:%.%.*' OR lower(v) LIKE '0:%:ffff:%.%.*')
             THEN '::ffff:' || substr(v, instr(lower(v), 'ffff:') + 5)
           WHEN (instr(v, ':') = 0 OR (v LIKE '%.%.%.%:%' AND instr(v, ':') > instr(v, '.'))) AND v LIKE '%.%.%.%'
             THEN substr(v, 1, instr(v, '.') + instr(substr(v, instr(v, '.') + 1), '.')) || '*'
           WHEN v LIKE '::%'
             THEN '0:0:*'
           WHEN instr(v, ':') > 0 AND instr(v, '::') = instr(v, ':')
             THEN COALESCE(NULLIF(ltrim(lower(substr(v, 1, instr(v, ':') - 1)), '0'), ''), '0') || ':0:*'
           WHEN instr(v, ':') > 0
             THEN COALESCE(NULLIF(ltrim(lower(substr(v, 1, instr(v, ':') - 1)), '0'), ''), '0')
               || ':'
               || COALESCE(NULLIF(ltrim(lower(CASE WHEN instr(substr(v, instr(v, ':') + 1), ':') > 0 THEN substr(substr(v, instr(v, ':') + 1), 1, instr(substr(v, instr(v, ':') + 1), ':') - 1) ELSE substr(v, instr(v, ':') + 1) END), '0'), ''), '0')
               || ':*'
           ELSE v
         END AS ip
    FROM stripped
)
UPDATE audit_log
   SET metadata = json_patch(
         metadata,
         (SELECT json_group_object(r.k, r.ip) FROM redacted r WHERE r.id = audit_log.id)
       )
 WHERE id IN (SELECT id FROM redacted);
