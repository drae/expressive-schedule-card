# Expressive Schedule Card

A weekly temperature schedule for Home Assistant in the style of [expressive-slider-card](https://github.com/drae/expressive-slider-card) and [expressive-climate-card](https://github.com/drae/expressive-climate-card). The schedule lives in a [schedule helper](https://www.home-assistant.io/integrations/schedule/), so it's HA's own data. It can also edit the schedule [held in a Hive receiver](#a-hive-receivers-own-schedule) on Zigbee2MQTT.

- One row per day, Monday first, with a block for each temperature. The colours run cool to warm, and frost shows as a snowflake.
- Drag the handle between two blocks to move a change. It moves in 30-minute steps and can't pass the next change. While you drag, a bubble shows the time.
- Tap a block to edit it below: its start time, its target, split it in two or remove it. You can also copy the day to the weekdays, the weekend or every day.
- On a phone, or anywhere the card has less than 480px of width, the week becomes a row of day buttons and the selected day a list of its changes. Tap a time or a temperature and − and + appear beside it; hold one to keep going. **Split** and **Remove** work on that change.
- A faint line on today's row marks the time now.
- Edits stay in the card until you press **Save**, and **Reset** puts the saved schedule back. Changed blocks show lighter until they're saved.
- In a Bubble Card pop-up, closing with unsaved changes asks whether to save or discard. That covers the close button, the backdrop and Escape. The back button can't be stopped, so the card reopens the pop-up and asks.

It is a single plain JavaScript file with no dependencies.

## Requirements

- A schedule helper made in the UI (**Settings → Devices & services → Helpers → Schedule**). Each block carries its temperature as block data, for example `temperature: 19.5`.
- [Spook](https://spook.boo) for `schedule.set_day`, which is how the card saves. Without Spook the card still shows the schedule but can't save it.

The card saves every day as back-to-back blocks from 00:00 to 24:00. The helper is then always `on`, and its `temperature` attribute is the target for the block that's running. Gaps in a schedule made elsewhere load as frost blocks.

## Running the heating from it

The card only edits the schedule. To drive a thermostat, use an automation that sets the climate's target whenever the helper's `temperature` attribute changes:

```yaml
triggers:
  - trigger: state
    entity_id: schedule.heating
    attribute: temperature
conditions:
  - condition: state
    entity_id: climate.thermostat
    state: heat
actions:
  - action: climate.set_temperature
    target:
      entity_id: climate.thermostat
    data:
      temperature: "{{ state_attr('schedule.heating', 'temperature') }}"
```

## A Hive receiver's own schedule

Hive receivers keep a weekly schedule themselves. With the receiver on [Zigbee2MQTT](https://www.zigbee2mqtt.io), the card can edit that one instead of a helper. Spook isn't needed.

> Heating only (SLR1, SLR1b, SLR1c, SLR1d). So far this is tested against a simulated receiver, not a real one.

```yaml
type: custom:expressive-schedule-card
entity: sensor.heating_receiver_schedule
script: script.heating_receiver_schedule
```

- A day holds up to six changes. 00:00 only counts when its temperature differs from the end of the day before.
- The step below `min` is off, shown as a snowflake. The receiver stores it as 1°.
- Only the days that need it are written, one at a time. Changing a day's last temperature can also rewrite the next day, so its early hours stay as shown.
- Unused slots are filled with repeats, 15 minutes apart, after the day's last change. The heating doesn't change, but a temporary change made on the thermostat ends at the next slot, filler included.
- A day only counts as saved once the receiver reports it back. If it doesn't, the card says so and keeps your edits. It doesn't send again by itself, because a write can arrive minutes late.
- After a Home Assistant restart the card shows the last week it knew until the receiver answers.
- The receiver only follows the schedule while it's in schedule mode, which the card doesn't change.

The card needs a sensor that collects the days, a script to call, and an automation that publishes. `mqtt.publish` is for admins only, even from a script, so the script fires an event and the automation does the publishing. That way the card works for everyone in the house. Replace `Hive receiver` with your receiver's name in Zigbee2MQTT, in all three places:

```yaml
template:
  - triggers:
      - trigger: mqtt
        topic: zigbee2mqtt/Hive receiver
    conditions:
      - condition: template
        value_template: >-
          {{ ((trigger.payload_json | default({}, true)).weekly_schedule | default({}, true)).days is defined }}
    sensor:
      - name: Heating receiver schedule
        unique_id: heating_receiver_schedule
        icon: mdi:calendar-clock
        state: >-
          {{ ((state_attr('sensor.heating_receiver_schedule', 'week') or {}).keys() | list
              + trigger.payload_json.weekly_schedule.days) | unique | list | count }}
        attributes:
          week: >-
            {% set ns = namespace(week=state_attr('sensor.heating_receiver_schedule', 'week') or {}) %}
            {% for day in trigger.payload_json.weekly_schedule.days %}
              {% set ns.week = dict(ns.week, **{day: trigger.payload_json.weekly_schedule.transitions}) %}
            {% endfor %}
            {{ ns.week }}

script:
  heating_receiver_schedule:
    alias: Heating receiver schedule
    description: Write one day to the receiver, or read the whole week when no day is given.
    mode: queued
    max: 10
    fields:
      day:
        description: Day to write, such as monday
      transitions:
        description: Six slots, each with transitionTime and heatSetpoint
    sequence:
      - event: heating_receiver_schedule
        event_data:
          day: "{{ day | default('') }}"
          transitions: "{{ transitions | default([]) }}"

automation:
  - id: heating_receiver_schedule
    alias: Heating receiver schedule
    mode: queued
    max: 10
    triggers:
      - trigger: event
        event_type: heating_receiver_schedule
    variables:
      day: "{{ trigger.event.data.day | default('') }}"
      slots: "{{ trigger.event.data.transitions | default([]) }}"
      times: "{{ slots | map(attribute='transitionTime') | map('string') | list }}"
      temperatures: "{{ slots | map(attribute='heatSetpoint') | map('float', 0) | list }}"
    actions:
      - choose:
          - conditions:
              - condition: template
                value_template: "{{ day == '' }}"
            sequence:
              - action: mqtt.publish
                data:
                  topic: zigbee2mqtt/Hive receiver/get
                  payload: '{"weekly_schedule": ""}'
                  retain: false
          - conditions:
              - condition: template
                value_template: >-
                  {{ day in ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
                     and slots | count == 6
                     and times | select('match', '([01][0-9]|2[0-3]):[0-5][0-9]$') | list | count == 6
                     and times == times | unique | sort
                     and temperatures | reject('eq', 1) | select('lt', 5) | list | count == 0
                     and temperatures | select('gt', 32) | list | count == 0 }}
            sequence:
              - action: mqtt.publish
                data:
                  topic: zigbee2mqtt/Hive receiver/set
                  payload: "{{ {'weekly_schedule': {'dayofweek': [day], 'transitions': slots}} | to_json }}"
                  retain: false
```

## Installation

Add this repository to HACS as a custom repository of type **Dashboard**, or load `expressive-schedule-card.js` as a dashboard resource of type **JavaScript module**.

## Example

```yaml
type: custom:bubble-card
card_type: pop-up
hash: "#heating-schedule"
name: Heating schedule
icon: mdi:calendar-clock
popup_mode: centered
width_desktop: 720px
full_width_on_mobile: true
cards:
  - type: custom:expressive-schedule-card
    entity: schedule.heating
```

## Options

| Option | Default | |
|---|---|---|
| `entity` | | the schedule helper, or the receiver's schedule sensor (required) |
| `script` | | the script that reads and writes the receiver (required with a sensor) |
| `attribute` | `temperature` | the block data key that holds the target |
| `min` / `max` | `10` / `25` | target range |
| `step` | `0.5` | target step |
| `frost` | `10` | at or below this, the target shows as a snowflake; `false` shows the number. Not used with a receiver |
| `time_step` | `30` | minutes per step when moving a change |
| `max_changes` | | limit the changes per day, counting midnight; with a receiver it's never more than 6 |
| `handles` | `selected` | `selected` shows drag handles on the selected day only; `all` shows them on every day |
| `settings` | | on/off entities shown in a Settings block at the top, each with `entity` and optional `name` and `info` (grey text under it). A tap switches the entity straight away; Save is only for the week. An entity that doesn't exist gets no row, and without any there's no block |
| `layout` | `week` | `week` shows every day with an editor below; `day` shows one day at a time with large controls and no scrolling at about 680 × 290px, for a small wall screen |
| `actions` | `true` | `false` leaves out the status, **Reset** and **Save** row, for a card that shows its own (as [expressive-kiosk-card](https://github.com/drae/expressive-kiosk-card) does) |
| `hash` | | the Bubble pop-up's hash, if the card can't find it by itself |

## Inside another card

A card that creates this one can show its own Save and Reset:

- `status` is `{ text, dirty, saving, canSave }`, and a `schedule-status` event fires when it changes.
- `save()` and `reset()` do what the buttons do.
- `customElements.get("expressive-schedule-card").hasDraft(entity)` tells whether unsaved edits are waiting.

## Tests

```sh
npm install
npm test
```

`Z2M=<folder> npm test` runs the receiver tests through Zigbee2MQTT's own converters, from a folder with `zigbee-herdsman-converters` installed.

## Licence

BSD 3-Clause. Copyright (c) 2026 Paul Owen.
