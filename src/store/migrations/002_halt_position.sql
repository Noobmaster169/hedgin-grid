-- the position a halted grid's halting check read (book, order and startup halts): its stop closes that less the
-- base, and nothing when the position is no longer it. Null for grids halted before this column, and when no
-- position was read: those fall back to the position the grid expects.
alter table grid add column halt_position_lots bigint;
