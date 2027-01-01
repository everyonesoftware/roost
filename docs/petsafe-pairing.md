# PetSafe pairing on the Nortek HUSBZB-1

## Product requirement

Roost must support a fresh setup: form its own Zigbee network on an unused coordinator, then pair the door directly in Roost. Home Assistant is compatibility evidence, not a prerequisite. Importing or resuming a Home Assistant network is not an acceptance path for this feature. Do not overwrite a saved network to test fresh setup.

## What is verified

- On the owner's Nortek at 57600 baud, Home Assistant's normal ZHA Add device flow admitted the PetSafe APA11-113808. The door reported Home Automation profile `0x0104`, endpoint `12`, and Door Lock server cluster `0x0101`. No special setup input or setting change was reported. This does not identify how the device authenticated during commissioning or establish that the same door can join a Roost-created network.
- The owner's container reported Bellows `1.3.0`, zigpy `2.5.2`, and ZHA `2.5.2`. The supplied startup log confirms `Switching to EZSP protocol version 4`. In [Bellows 1.3.0](https://github.com/zigpy/bellows/blob/5293dcb158676dc456ce6d716de263c2d440ba93/bellows/zigbee/application.py#L1428-L1448), ordinary permit and per-device key enrollment are separate paths. Although the [EZSP v4 command table](https://github.com/zigpy/bellows/blob/5293dcb158676dc456ce6d716de263c2d440ba93/bellows/ezsp/v4/commands.py#L1133) lists a temporary link-key operation, [the v4 adapter returns success without programming a temporary key and makes no policy change in that hook](https://github.com/zigpy/bellows/blob/5293dcb158676dc456ce6d716de263c2d440ba93/bellows/ezsp/v4/__init__.py#L39-L50). Do not infer hardware support from the command table or generic join helper.
- Roost forms its network with the public Zigbee joining key (`ZigBeeAlliance09`) as the Trust Center link key. On 2026-12-30 the owner accepted that a listener nearby during the join window could capture the network key. This has been verified against wire fixtures only, not against the door.

## Pairing on the Nortek (Windows)

1. Scan for coordinators and check for a saved network. If the radio holds a network that Roost did not create with the joining key, choose **Replace network** (this erases it), or **Create Zigbee network** on an empty radio.
2. Rescan, check the saved network, then choose **Pair PetSafe** and put the door in pairing mode.
3. Roost opens joining for up to 60 seconds, closes it as soon as a device joins, reads the model on endpoint 12 and the lock position without actuation, and only then saves the door.

The radio refuses joins and unsecured rejoins at all other times. If closing the window is not confirmed, Roost resets the radio. The radio also expires the window itself.

Not yet verified on hardware: that the door joins a Roost network, and that it answers the APS-encrypted reads Roost requires. If a device joins but cannot be verified, reset the door before retrying.

### Reading a failed attempt

Each attempt adds a **PetSafe pairing attempt** entry to the owner's Logs page, for example
`stage=no_device channel=15 child_slots=6>6 window=60012ms fault=none joins=none children=0 callbacks=none`.
It holds counts and status codes only.

- `joins` is `status:decision x count` from the radio's Trust Center join callback. Roost accepts
  only `1:0` (new unsecured join, given the network key). Status `0` or `3` is a rejoin from a
  device that still remembers a network; decision `2` is a denial.
- `child_slots` is the radio's child device limit before and after. Roost raises it only from 0.
- `step` and `status` name the network bring-up command that failed before joining opened.
- `children` counts devices that attached directly to the coordinator.
- `callbacks` lists every radio callback ID seen, in hexadecimal, with its count.
- `joins=none children=0` means the radio reported no join. It cannot show whether the door was
  out of range, not searching, or searching without choosing this network.

## Herdsman replacement candidate (pairing disabled)

The TypeScript server has an opt-in `startServer({zigbeeHerdsman: …})` path pinned to `zigbee-herdsman` 11.4.2 and `ember`. Normal service startup does not select it yet. The candidate does not call permit-join, does not offer pairing, and blocks the old serial routes while its controller owns the port. It requires an explicit dedicated coordinator and private app-data paths. Herdsman startup is not passive: it can form or restore a network. Do not run it against an in-use coordinator as a compatibility probe.

Testing uses a disposable database with an existing enrollment fixture. The owner-only reporting request binds and configures Door Lock and Power Configuration reporting for endpoint 12. Callback telemetry must match the stored network, device and endpoint. Settings refreshes saved observations while open without querying the radio; the one-second UI refresh cadence is not a measurement of door reporting delay. A fresh lock read and matched response are required to confirm actuation. Disable both adapter recovery and endpoint deferred delivery for control. No hardware test, real enrollment procedure, or production cutover is verified; retain the Nortek helper until those gates pass.
