# Spec Delta

## Purpose

Lets a long job that repeats steps for many items go on where it stopped after a failure, a restart or a switched-off computer, without doing finished items again or losing what it found.

## ADDED Requirements

### Requirement: Progress is saved after every item

In a repeat over a page list, the extension MUST save the run's progress on the device after each finished item: which items are done, the result page, and the rows found so far. An item and its rows MUST be saved together, so that neither is kept without the other.

#### Scenario: Power cut after item 400

- **WHEN** the computer loses power while the run does item 401
- **THEN** items 1 to 400 are known as done and all their rows are kept

#### Scenario: Power cut between row and progress

- **WHEN** the computer loses power at any moment while an item is being finished
- **THEN** after continuing, that item's row is there exactly once

### Requirement: An interrupted job continues by itself

When Chrome starts again, or the run's tab was closed or lost, an unfinished run with saved progress MUST continue without the user and without doing finished items again. An item that was not finished MUST be done again from its first step. The steps before the repeat MUST run again to reach the list, without saving their files or rows twice.

#### Scenario: Computer switched off overnight

- **WHEN** the computer is switched off at item 400 of 1,200 and Chrome starts the next morning
- **THEN** the same run goes on with the first item that is not done and opens none of the 400 again

#### Scenario: Computer was asleep

- **WHEN** the computer sleeps for two hours in the middle of an item and wakes up
- **THEN** that item is tried again and the run goes on

#### Scenario: Search is filled in by steps

- **WHEN** the list appears only after the workflow typed a search
- **THEN** the continued run types the search again before it goes on with the items

### Requirement: Items are recognised, not counted

When a run continues, or a result page was loaded again, the extension MUST recognise finished items by their link address, or by their text when they have no link, and not by their position. It MUST also look at the result page before the one where it stopped, because items may have moved there.

#### Scenario: New ads at the top

- **WHEN** 10 new ads were added to the top of the list before the run continued on page 14
- **THEN** no finished ad is opened again and no ad that was still to do is left out because it moved

#### Scenario: Ads were removed

- **WHEN** 5 finished ads disappeared, so that ads still to do moved from page 14 to page 13
- **THEN** those ads are found on page 13 and done

#### Scenario: Saved page no longer opens the list

- **WHEN** the address of page 14 no longer shows the list
- **THEN** the run starts on the first page, goes through the pages and does only the items that are not done

### Requirement: Short problems are waited out

When a page does not load, does not answer in time or the computer is offline, the run MUST try the same item again after growing pauses, at most three times. While the computer is offline, the run MUST wait until it is online and MUST NOT count attempts. The computer MUST NOT be kept awake during these pauses.

#### Scenario: Internet is gone for 20 minutes

- **WHEN** the connection is lost at item 50 and comes back after 20 minutes
- **THEN** the run goes on with item 50 and no item is left out

#### Scenario: Site answers with an error once

- **WHEN** an ad's page fails to load and loads on the second attempt
- **THEN** the ad is done and the run log shows the failed attempt

### Requirement: One bad item does not end the job

When an item still fails after its attempts, or its page lacks something a step needs, the run MUST set it aside, go on, and try it once more at the end. Items that fail then too MUST be left out, and the run MUST end `succeeded` with a warning that gives their number. The panel MUST list them with their links.

#### Scenario: Removed ad

- **WHEN** 1 of 1,200 ads answers "not found" every time
- **THEN** the other 1,199 are done, and the result says that one item was left out and shows its link

#### Scenario: Works at the end

- **WHEN** an ad that failed at first opens normally in the last attempt
- **THEN** it is done and no warning about it remains

### Requirement: Many bad items stop the job

When five items in a row fail, or more than one tenth of at least 50 items, the run MUST stop as failed and keep its progress. Items set aside in that row of failures MUST count as not done. When those items failed because something was not found on the page, the run MUST follow the rules for a changed page.

#### Scenario: Site changed its design

- **WHEN** five ads in a row have no element that a required step needs
- **THEN** the run stops for repair and does not go through the remaining 1,000 ads

#### Scenario: Site is down

- **WHEN** five ads in a row fail to load although the computer is online
- **THEN** the run ends as failed and says how many items are done and that the job can be continued

### Requirement: The user can continue a stopped job

A run that failed or was stopped by the user MUST keep its progress when it finished at least one item. The panel MUST show how many items are done and offer to continue, to start over, and to save the rows found so far. Continuing MUST start a new run that takes over the progress.

#### Scenario: Continue after a failure

- **WHEN** a run failed after 600 items and the user chooses "Continue"
- **THEN** a new run does the remaining items and its file holds the rows of both

#### Scenario: Start over

- **WHEN** the user chooses "Start over"
- **THEN** the panel warns that unsaved rows are lost, and after the user confirms the next run does every item

#### Scenario: Stopped on purpose

- **WHEN** the user stops a running job
- **THEN** it does not continue by itself, also after a restart of Chrome

### Requirement: The next scheduled run takes over a failed job

When a scheduled run starts and the workflow's last run failed with saved progress, it MUST take over that progress if the workflow's inputs are the same. It MUST start on the first result page, so that items added since are found, and MUST NOT open finished items again.

#### Scenario: Failed yesterday

- **WHEN** Monday's run failed after 600 items and Tuesday's run is due
- **THEN** Tuesday's run does the new ads and the ones Monday did not reach

#### Scenario: Other inputs

- **WHEN** the failed run searched for November and the next run searches for December
- **THEN** the next run starts without the saved progress

### Requirement: Progress is used only where it still fits

Progress MUST be taken over by a new version of the workflow only when the repeated steps differ in nothing but how their elements are found. Otherwise the panel MUST say that the job starts over, and MUST keep the rows until the user saves or discards them.

#### Scenario: Repaired element

- **WHEN** a repair changed only how "Töö tüüp" is found
- **THEN** the job continues with the repaired version

#### Scenario: Different condition

- **WHEN** the user changed the condition from "osaline" to "täistööaeg"
- **THEN** the finished items are not skipped and the panel says that the job starts over

### Requirement: Unfinished jobs end after a week

An unfinished run MUST continue by itself only within 7 days after its last finished item. After that it MUST end as failed with its progress and rows kept for the user. Progress MUST be deleted when the job succeeds, the user starts over, or the workflow is deleted.

#### Scenario: Back from a long holiday

- **WHEN** Chrome starts 10 days after a job was interrupted
- **THEN** the run is reported as failed and the panel offers to continue it

### Requirement: The user sees that a job continued

While a job runs, the panel MUST show how many items are done. When a run continued, the panel and the run log MUST say when and why it had stopped and how many items it skipped as already done.

#### Scenario: Morning after a restart

- **WHEN** the user opens the panel after the job continued by itself
- **THEN** it says that the job stopped when Chrome closed, continued at 08:12 and has 430 items done

### Requirement: Saved progress stays on the device

Links, texts and rows in saved progress MUST NOT be sent to the backend, put in an email, or included in a backup or export. Counts of done and left-out items MAY be sent with the run's result.

#### Scenario: Failure email

- **WHEN** a job fails after 600 items
- **THEN** the email says that 600 items are done and that the job can be continued, and holds no link or row

### Requirement: Test runs keep no progress

Test runs, trials and replays MUST NOT save progress or take over progress.

#### Scenario: Trial beside a stopped job

- **WHEN** the user starts a trial while a stopped job has 600 items done
- **THEN** the trial does its own first items and the 600 stay saved
