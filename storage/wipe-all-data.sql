-- Remove every row from all recall tables (network, DOM/AX, visits, cookies, WS, knowledge, metrics).
-- Intended to run with PRAGMA foreign_keys = OFF so delete order is independent of FK graph.

PRAGMA foreign_keys = OFF;
BEGIN IMMEDIATE;

DELETE FROM correlations;
DELETE FROM api_endpoint_examples;
DELETE FROM ax_diffs;
DELETE FROM network_responses;
DELETE FROM websocket_messages;
DELETE FROM cookies;
DELETE FROM interactions;
DELETE FROM ax_snapshots;
DELETE FROM page_visits;
DELETE FROM network_requests;
DELETE FROM websocket_sessions;
DELETE FROM cookie_snapshots;
DELETE FROM target_sessions;
DELETE FROM domain_knowledge;
DELETE FROM api_endpoints;
DELETE FROM browser_sessions;
DELETE FROM metrics;
DELETE FROM recall_cards;

COMMIT;
PRAGMA foreign_keys = ON;
