#!/bin/sh
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v app_password="$SCORING_APP_PASSWORD" \
  -v mv_password="$MV_REFRESH_PASSWORD" <<'SQL'
CREATE ROLE scoring_app LOGIN PASSWORD :'app_password';
CREATE ROLE mv_refresher LOGIN PASSWORD :'mv_password';
GRANT mv_refresher TO scoring_app;
GRANT CONNECT ON DATABASE scoring TO scoring_app, mv_refresher;
GRANT USAGE, CREATE ON SCHEMA public TO scoring_app, mv_refresher;
CREATE DATABASE scoring_test;
GRANT CONNECT ON DATABASE scoring_test TO scoring_app, mv_refresher;
SQL

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname scoring_test <<'SQL'
GRANT USAGE, CREATE ON SCHEMA public TO scoring_app, mv_refresher;
SQL
