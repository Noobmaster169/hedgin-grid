-- long and short grids: a grid's mode (null = neutral, every grid before this column), the opening order's fill and
-- transaction, and the stop of a grid whose opening order did not fill. Only widens: no row changes.
alter table grid add column mode text check (mode in ('neutral', 'long', 'short'));
alter table grid drop constraint grid_stopped_by_check, add constraint grid_stopped_by_check check (stopped_by in ('user', 'stop-below', 'stop-above', 'open-failed'));
alter table fill drop constraint fill_via_check, add constraint fill_via_check check (via in ('stream', 'book', 'stop', 'close', 'open'));
alter table order_tx drop constraint order_tx_kind_check, add constraint order_tx_kind_check check (kind in ('place', 'cancel', 'close', 'open'));
