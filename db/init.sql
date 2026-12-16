CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE spaces (
    key text PRIMARY KEY,
    name text NOT NULL,
    category text NOT NULL
);

CREATE TABLE pages (
    slug text PRIMARY KEY,
    space_key text NOT NULL REFERENCES spaces(key),
    title text NOT NULL,
    body text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE issues (
    key text PRIMARY KEY,
    space_key text NOT NULL REFERENCES spaces(key),
    title text NOT NULL,
    status text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
