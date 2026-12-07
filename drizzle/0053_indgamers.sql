-- Ind[ie] Gamers is the eighth site, reached at /api/carrel/v1 on its own Worker for its devlog posts, game pages and
-- media library. The Owner holds it; nobody else until it is shared, as in 0014.
INSERT INTO projects (slug, name, site) VALUES ('indgamers', 'Ind[ie] Gamers', 'indgamers')
  ON CONFLICT (slug) DO NOTHING;
