-- Site (`site:*`) and admin (`admin:*`) scopes have been removed. Drop the
-- site_scope_grants table and strip those scopes from stored rows.

DROP INDEX IF EXISTS idx_site_scope_grants_admin;
DROP INDEX IF EXISTS idx_site_scope_grants_grantee;
DROP TABLE IF EXISTS site_scope_grants;

DELETE FROM oauth_codes
 WHERE json_valid(scopes)
   AND EXISTS (
     SELECT 1 FROM json_each(scopes) s
      WHERE s.value LIKE 'site:%' OR s.value LIKE 'admin:%'
   );

UPDATE oauth_apps
   SET allowed_scopes = COALESCE(
         (SELECT json_group_array(s.value) FROM json_each(oauth_apps.allowed_scopes) s
           WHERE s.value NOT LIKE 'site:%' AND s.value NOT LIKE 'admin:%'),
         '[]'
       )
 WHERE json_valid(allowed_scopes)
   AND (allowed_scopes LIKE '%site:%' OR allowed_scopes LIKE '%admin:%');

UPDATE oauth_apps
   SET optional_scopes = COALESCE(
         (SELECT json_group_array(s.value) FROM json_each(oauth_apps.optional_scopes) s
           WHERE s.value NOT LIKE 'site:%' AND s.value NOT LIKE 'admin:%'),
         '[]'
       )
 WHERE json_valid(optional_scopes)
   AND (optional_scopes LIKE '%site:%' OR optional_scopes LIKE '%admin:%');

UPDATE oauth_consents
   SET scopes = COALESCE(
         (SELECT json_group_array(s.value) FROM json_each(oauth_consents.scopes) s
           WHERE s.value NOT LIKE 'site:%' AND s.value NOT LIKE 'admin:%'),
         '[]'
       )
 WHERE json_valid(scopes)
   AND (scopes LIKE '%site:%' OR scopes LIKE '%admin:%');

DELETE FROM oauth_consents WHERE scopes = '[]';

UPDATE oauth_tokens
   SET scopes = COALESCE(
         (SELECT json_group_array(s.value) FROM json_each(oauth_tokens.scopes) s
           WHERE s.value NOT LIKE 'site:%' AND s.value NOT LIKE 'admin:%'),
         '[]'
       )
 WHERE json_valid(scopes)
   AND (scopes LIKE '%site:%' OR scopes LIKE '%admin:%');

DELETE FROM oauth_tokens WHERE scopes = '[]';

UPDATE personal_access_tokens
   SET scopes = COALESCE(
         (SELECT json_group_array(s.value) FROM json_each(personal_access_tokens.scopes) s
           WHERE s.value NOT LIKE 'site:%' AND s.value NOT LIKE 'admin:%'),
         '[]'
       )
 WHERE json_valid(scopes)
   AND (scopes LIKE '%site:%' OR scopes LIKE '%admin:%');

DELETE FROM personal_access_tokens WHERE scopes = '[]';
