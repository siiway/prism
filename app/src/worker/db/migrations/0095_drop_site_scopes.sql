-- Site (`site:*`) and admin (`admin:*`) scopes have been removed. Drop the
-- site_scope_grants table and strip those scopes from stored rows (both JSON
-- arrays and legacy space-separated lists), deleting rows left empty only when
-- they actually held a removed scope.

DROP INDEX IF EXISTS idx_site_scope_grants_admin;
DROP INDEX IF EXISTS idx_site_scope_grants_grantee;
DROP TABLE IF EXISTS site_scope_grants;

DELETE FROM oauth_codes
 WHERE (scopes LIKE '%site:%' OR scopes LIKE '%admin:%')
   AND json_valid(
         CASE WHEN json_valid(scopes) THEN scopes
              ELSE '["' || replace(trim(scopes), ' ', '","') || '"]'
         END
       )
   AND EXISTS (
     SELECT 1
       FROM json_each(
         CASE WHEN json_valid(scopes) THEN scopes
              ELSE '["' || replace(trim(scopes), ' ', '","') || '"]'
         END
       ) s
      WHERE s.value LIKE 'site:%' OR s.value LIKE 'admin:%'
   );

DELETE FROM oauth_device_codes
 WHERE (scopes LIKE '%site:%' OR scopes LIKE '%admin:%')
   AND json_valid(
         CASE WHEN json_valid(scopes) THEN scopes
              ELSE '["' || replace(trim(scopes), ' ', '","') || '"]'
         END
       )
   AND EXISTS (
     SELECT 1
       FROM json_each(
         CASE WHEN json_valid(scopes) THEN scopes
              ELSE '["' || replace(trim(scopes), ' ', '","') || '"]'
         END
       ) s
      WHERE s.value LIKE 'site:%' OR s.value LIKE 'admin:%'
   );

UPDATE oauth_apps
   SET allowed_scopes = COALESCE(
         (SELECT json_group_array(s.value)
            FROM json_each(
              CASE WHEN json_valid(oauth_apps.allowed_scopes) THEN oauth_apps.allowed_scopes
                   ELSE '["' || replace(trim(oauth_apps.allowed_scopes), ' ', '","') || '"]'
              END
            ) s
           WHERE s.value != '' AND s.value NOT LIKE 'site:%' AND s.value NOT LIKE 'admin:%'),
         '[]'
       )
 WHERE (allowed_scopes LIKE '%site:%' OR allowed_scopes LIKE '%admin:%')
   AND json_valid(
         CASE WHEN json_valid(allowed_scopes) THEN allowed_scopes
              ELSE '["' || replace(trim(allowed_scopes), ' ', '","') || '"]'
         END
       )
   AND EXISTS (
     SELECT 1
       FROM json_each(
         CASE WHEN json_valid(allowed_scopes) THEN allowed_scopes
              ELSE '["' || replace(trim(allowed_scopes), ' ', '","') || '"]'
         END
       ) s
      WHERE s.value LIKE 'site:%' OR s.value LIKE 'admin:%'
   );

UPDATE oauth_apps
   SET optional_scopes = COALESCE(
         (SELECT json_group_array(s.value)
            FROM json_each(
              CASE WHEN json_valid(oauth_apps.optional_scopes) THEN oauth_apps.optional_scopes
                   ELSE '["' || replace(trim(oauth_apps.optional_scopes), ' ', '","') || '"]'
              END
            ) s
           WHERE s.value != '' AND s.value NOT LIKE 'site:%' AND s.value NOT LIKE 'admin:%'),
         '[]'
       )
 WHERE (optional_scopes LIKE '%site:%' OR optional_scopes LIKE '%admin:%')
   AND json_valid(
         CASE WHEN json_valid(optional_scopes) THEN optional_scopes
              ELSE '["' || replace(trim(optional_scopes), ' ', '","') || '"]'
         END
       )
   AND EXISTS (
     SELECT 1
       FROM json_each(
         CASE WHEN json_valid(optional_scopes) THEN optional_scopes
              ELSE '["' || replace(trim(optional_scopes), ' ', '","') || '"]'
         END
       ) s
      WHERE s.value LIKE 'site:%' OR s.value LIKE 'admin:%'
   );

-- Delete consents, tokens, and PATs that only held removed scopes (leaving
-- already-empty rows untouched), then strip removed scopes from mixed rows.

DELETE FROM oauth_consents
 WHERE (scopes LIKE '%site:%' OR scopes LIKE '%admin:%')
   AND json_valid(
         CASE WHEN json_valid(scopes) THEN scopes
              ELSE '["' || replace(trim(scopes), ' ', '","') || '"]'
         END
       )
   AND EXISTS (
     SELECT 1
       FROM json_each(
         CASE WHEN json_valid(scopes) THEN scopes
              ELSE '["' || replace(trim(scopes), ' ', '","') || '"]'
         END
       ) s
      WHERE s.value LIKE 'site:%' OR s.value LIKE 'admin:%'
   )
   AND NOT EXISTS (
     SELECT 1
       FROM json_each(
         CASE WHEN json_valid(scopes) THEN scopes
              ELSE '["' || replace(trim(scopes), ' ', '","') || '"]'
         END
       ) s
      WHERE s.value != '' AND s.value NOT LIKE 'site:%' AND s.value NOT LIKE 'admin:%'
   );

UPDATE oauth_consents
   SET scopes = (
         SELECT json_group_array(s.value)
           FROM json_each(
             CASE WHEN json_valid(oauth_consents.scopes) THEN oauth_consents.scopes
                  ELSE '["' || replace(trim(oauth_consents.scopes), ' ', '","') || '"]'
             END
           ) s
          WHERE s.value != '' AND s.value NOT LIKE 'site:%' AND s.value NOT LIKE 'admin:%'
       )
 WHERE (scopes LIKE '%site:%' OR scopes LIKE '%admin:%')
   AND json_valid(
         CASE WHEN json_valid(scopes) THEN scopes
              ELSE '["' || replace(trim(scopes), ' ', '","') || '"]'
         END
       )
   AND EXISTS (
     SELECT 1
       FROM json_each(
         CASE WHEN json_valid(scopes) THEN scopes
              ELSE '["' || replace(trim(scopes), ' ', '","') || '"]'
         END
       ) s
      WHERE s.value LIKE 'site:%' OR s.value LIKE 'admin:%'
   );

DELETE FROM oauth_tokens
 WHERE (scopes LIKE '%site:%' OR scopes LIKE '%admin:%')
   AND json_valid(
         CASE WHEN json_valid(scopes) THEN scopes
              ELSE '["' || replace(trim(scopes), ' ', '","') || '"]'
         END
       )
   AND EXISTS (
     SELECT 1
       FROM json_each(
         CASE WHEN json_valid(scopes) THEN scopes
              ELSE '["' || replace(trim(scopes), ' ', '","') || '"]'
         END
       ) s
      WHERE s.value LIKE 'site:%' OR s.value LIKE 'admin:%'
   )
   AND NOT EXISTS (
     SELECT 1
       FROM json_each(
         CASE WHEN json_valid(scopes) THEN scopes
              ELSE '["' || replace(trim(scopes), ' ', '","') || '"]'
         END
       ) s
      WHERE s.value != '' AND s.value NOT LIKE 'site:%' AND s.value NOT LIKE 'admin:%'
   );

UPDATE oauth_tokens
   SET scopes = (
         SELECT json_group_array(s.value)
           FROM json_each(
             CASE WHEN json_valid(oauth_tokens.scopes) THEN oauth_tokens.scopes
                  ELSE '["' || replace(trim(oauth_tokens.scopes), ' ', '","') || '"]'
             END
           ) s
          WHERE s.value != '' AND s.value NOT LIKE 'site:%' AND s.value NOT LIKE 'admin:%'
       )
 WHERE (scopes LIKE '%site:%' OR scopes LIKE '%admin:%')
   AND json_valid(
         CASE WHEN json_valid(scopes) THEN scopes
              ELSE '["' || replace(trim(scopes), ' ', '","') || '"]'
         END
       )
   AND EXISTS (
     SELECT 1
       FROM json_each(
         CASE WHEN json_valid(scopes) THEN scopes
              ELSE '["' || replace(trim(scopes), ' ', '","') || '"]'
         END
       ) s
      WHERE s.value LIKE 'site:%' OR s.value LIKE 'admin:%'
   );

DELETE FROM personal_access_tokens
 WHERE (scopes LIKE '%site:%' OR scopes LIKE '%admin:%')
   AND json_valid(
         CASE WHEN json_valid(scopes) THEN scopes
              ELSE '["' || replace(trim(scopes), ' ', '","') || '"]'
         END
       )
   AND EXISTS (
     SELECT 1
       FROM json_each(
         CASE WHEN json_valid(scopes) THEN scopes
              ELSE '["' || replace(trim(scopes), ' ', '","') || '"]'
         END
       ) s
      WHERE s.value LIKE 'site:%' OR s.value LIKE 'admin:%'
   )
   AND NOT EXISTS (
     SELECT 1
       FROM json_each(
         CASE WHEN json_valid(scopes) THEN scopes
              ELSE '["' || replace(trim(scopes), ' ', '","') || '"]'
         END
       ) s
      WHERE s.value != '' AND s.value NOT LIKE 'site:%' AND s.value NOT LIKE 'admin:%'
   );

UPDATE personal_access_tokens
   SET scopes = (
         SELECT json_group_array(s.value)
           FROM json_each(
             CASE WHEN json_valid(personal_access_tokens.scopes) THEN personal_access_tokens.scopes
                  ELSE '["' || replace(trim(personal_access_tokens.scopes), ' ', '","') || '"]'
             END
           ) s
          WHERE s.value != '' AND s.value NOT LIKE 'site:%' AND s.value NOT LIKE 'admin:%'
       )
 WHERE (scopes LIKE '%site:%' OR scopes LIKE '%admin:%')
   AND json_valid(
         CASE WHEN json_valid(scopes) THEN scopes
              ELSE '["' || replace(trim(scopes), ' ', '","') || '"]'
         END
       )
   AND EXISTS (
     SELECT 1
       FROM json_each(
         CASE WHEN json_valid(scopes) THEN scopes
              ELSE '["' || replace(trim(scopes), ' ', '","') || '"]'
         END
       ) s
      WHERE s.value LIKE 'site:%' OR s.value LIKE 'admin:%'
   );
