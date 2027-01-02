-- A page of scheduled tasks is read in creation order for one state, one
-- creator or both, and had only the plain creation order to walk: every task
-- of another state or creator before and among the page was read too (#6971).
-- Each index starts with its filters and ends in that order, so a page is one
-- seek and its own rows. `schedule_tasks_listing` serves the page without a filter.
CREATE INDEX schedule_tasks_state_listing ON schedule_tasks(state, created_at, id);
CREATE INDEX schedule_tasks_creator_listing
  ON schedule_tasks(creator_principal_id, created_at, id);
CREATE INDEX schedule_tasks_creator_state_listing
  ON schedule_tasks(creator_principal_id, state, created_at, id);
