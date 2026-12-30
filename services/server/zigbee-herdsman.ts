import type { Controller, Events } from 'zigbee-herdsman';
import type { PetSafeTransport } from './petsafe-zigbee.js';
import type { ZigbeeTarget } from './zigbee.js';

export type HerdsmanOptions = ConstructorParameters<typeof Controller>[0];
export type HerdsmanController = Pick<Controller,'start'|'stop'|'on'|'off'|'getNetworkParameters'|'getDeviceByIeeeAddr'|'getDevicesByType'|'isAdapterDisconnected'>;
export type HerdsmanCandidate = {
  target: ZigbeeTarget;
  options: HerdsmanOptions;
  // Controller.start() can form or restore a network. Never infer permission from discovery.
  dedicatedCoordinator: true;
  createController?: (options: HerdsmanOptions) => HerdsmanController;
};
export type DoorReport = {target:ZigbeeTarget; network:string; ieee:string; endpoint:12; lockState?:'locked'|'unlocked'|'not_fully_locked'; batteryVolts?:number};
const lock = 'closuresDoorLock', power = 'genPowerCfg';
// Disable both adapter recovery and Endpoint's delayed sleepy-device queue.
const requestOptions = {timeout:4_000,disableRecovery:true,sendPolicy:'immediate'} as const;
const hex = (value: string) => value.toLowerCase().replace(/^0x/,'');
const sameTarget = (a: ZigbeeTarget,b: ZigbeeTarget) => a.port === b.port && a.instanceId === b.instanceId;
const lockState = (value: unknown) => value === 1 ? 'locked' : value === 2 ? 'unlocked' : value === 0 ? 'not_fully_locked' : undefined;
const batteryVolts = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 254 ? value / 10 : undefined;

export async function startHerdsmanCandidate(config: HerdsmanCandidate, observe: (report: DoorReport) => void) {
  if (config.dedicatedCoordinator !== true || !/^COM[1-9][0-9]{0,4}$/.test(config.target.port) ||
      config.options.transport.adapter !== 'ember' || config.options.transport.path !== config.target.port ||
      config.options.adapter.forceStartWithInconsistentAdapterConfiguration) throw new Error('A dedicated Ember coordinator configuration is required');
  const {network: settings} = config.options;
  const validBytes = (values: number[] | undefined, length: number) => values?.length === length && values.every(value => Number.isInteger(value) && value >= 0 && value <= 255);
  if (!validBytes(settings.networkKey,16) || !validBytes(settings.extendedPanID,8) || settings.networkKeyDistribute !== false) {
    throw new Error('Explicit local Zigbee network settings are required');
  }
  const options: HerdsmanOptions = {...config.options,acceptJoiningDeviceHandler:async () => false};
  let controller: HerdsmanController;
  if (config.createController) controller = config.createController(options);
  else {
    const lib = await import('zigbee-herdsman');
    // Upstream debug/mismatch messages may contain keys. Never forward library text.
    const discard = () => {};
    lib.setLogger({debug:discard,info:discard,warning:discard,error:discard});
    controller = new lib.Controller(options);
  }
  let network: string;
  try {
    await controller.start(AbortSignal.timeout(30_000));
    network = hex((await controller.getNetworkParameters()).extendedPanID);
    // Ember configuration takes byte order on wire; getNetworkParameters returns display order.
    if (!/^[0-9a-f]{16}$/.test(network) || network !== Buffer.from(settings.extendedPanID!).reverse().toString('hex')) throw new Error('Unexpected Zigbee network');
  } catch {
    await controller.stop().catch(() => {});
    throw new Error('Could not start the dedicated Ember coordinator');
  }
  let active = true;
  const disconnected = () => { active = false; };
  const connected = () => active && !controller.isAdapterDisconnected();
  const endpointFor = (ieee: string) => {
    const device = controller.getDeviceByIeeeAddr(`0x${ieee}`);
    if (!device || hex(device.ieeeAddr) !== ieee || device.manufacturerName !== 'PetSafe' || device.modelID !== 'APA11-113808') return;
    const endpoint = device.getEndpoint(12);
    if (endpoint?.profileID === 0x0104 && endpoint.supportsInputCluster(lock)) return endpoint;
  };
  const onMessage = ({type,device,endpoint,cluster,data}: Events.MessagePayload) => {
    if (!connected() || type !== 'attributeReport' || !data || Array.isArray(data) || Buffer.isBuffer(data)) return;
    const ieee = hex(device.ieeeAddr);
    if (controller.getDeviceByIeeeAddr(device.ieeeAddr) !== device || endpoint.ID !== 12 || endpointFor(ieee) !== endpoint) return;
    const state = cluster === lock || cluster === 0x0101 ? lockState(data.lockState) : undefined;
    const volts = (cluster === power || cluster === 1) && endpoint.supportsInputCluster(power) ? batteryVolts(data.batteryVoltage) : undefined;
    if (state || volts !== undefined) observe({target:config.target,network,ieee,endpoint:12,lockState:state,batteryVolts:volts});
  };
  controller.on('message',onMessage);
  controller.on('adapterDisconnected',disconnected);

  async function verifyExistingDoor(ieee: string, authorize: () => Promise<void>): Promise<DoorReport | undefined> {
    if (!connected() || !/^(?!0{16}$|f{16}$)[0-9a-f]{16}$/.test(ieee)) return;
    const endpoint = endpointFor(ieee);
    if (!endpoint) return;
    const matched = () => connected() && endpointFor(ieee) === endpoint;
    try {
      await authorize();
      if (!matched()) return;
      const identity = await endpoint.read('genBasic',['manufacturerName','modelId'],requestOptions);
      if (!matched() || identity.manufacturerName !== 'PetSafe' || identity.modelId !== 'APA11-113808') return;
      await authorize();
      if (!matched()) return;
      const state = lockState((await endpoint.read(lock,['lockState'],requestOptions)).lockState);
      if (matched() && state) return {target:config.target,network,ieee,endpoint:12,lockState:state};
    } catch { /* An unavailable device is not an enrollment. */ }
  }

  const operate: PetSafeTransport = async (target,command,authorize) => {
    if (command.kind === 'pair') return {stage:'unsupported'};
    if (!sameTarget(target,config.target) || command.network !== network || !connected() || command.endpoint !== 12) return {stage:'network_mismatch'};
    const endpoint = endpointFor(command.ieee);
    if (!endpoint) return {stage:'identity_unconfirmed'};
    const matched = () => connected() && endpointFor(command.ieee) === endpoint;
    const identity = {network,ieee:command.ieee,endpoint:12};
    await authorize();
    if (!matched()) return {stage:'changed'};
    if (command.kind === 'configure_reporting') {
      const coordinator = controller.getDevicesByType('Coordinator')[0]?.getEndpoint(1);
      if (!coordinator || !endpoint.supportsInputCluster(power)) return {stage:'reporting_unconfirmed'};
      try {
        const step = async (operation: () => Promise<void>) => {
          await authorize();
          if (!matched()) throw new Error('Device changed');
          await operation();
        };
        await step(() => endpoint.bind(lock,coordinator));
        await step(() => endpoint.configureReporting(lock,[{attribute:'lockState',minimumReportInterval:0,maximumReportInterval:300}],requestOptions));
        await step(() => endpoint.bind(power,coordinator));
        await step(() => endpoint.configureReporting(power,[{attribute:'batteryVoltage',minimumReportInterval:60,maximumReportInterval:3600,reportableChange:1}],requestOptions));
      } catch { return {stage:'reporting_unconfirmed'}; }
      return {stage:matched() ? 'reporting_configured' : 'reporting_unconfirmed'};
    }
    let responded = false;
    const control = command.kind !== 'read';
    if (control) {
      try {
        const reply = await endpoint.command(lock,command.kind === 'lock' ? 'lockDoor' : 'unlockDoor',{pincodevalue:Buffer.alloc(0)},requestOptions);
        responded = reply?.status === 0;
      } catch { /* A missing response must never replay actuation. */ }
    }
    let state: ReturnType<typeof lockState>, volts: number | undefined;
    if (matched()) {
      try { state = lockState((await endpoint.read(lock,['lockState'],requestOptions)).lockState); } catch { /* unknown */ }
      if (!control && matched() && endpoint.supportsInputCluster(power)) {
        try { volts = batteryVolts((await endpoint.read(power,['batteryVoltage'],requestOptions)).batteryVoltage); } catch { /* optional */ }
      }
    }
    if (!matched()) return {stage:control ? 'control_unconfirmed' : 'read_unconfirmed'};
    return {...identity,lockState:state,batteryVolts:volts,stage:control ?
      responded && state === (command.kind === 'lock' ? 'locked' : 'unlocked') ? 'controlled' : 'control_unconfirmed' :
      state || volts !== undefined ? 'read' : 'read_unconfirmed'};
  };
  return {operate,verifyExistingDoor,async close() {
    active = false;
    controller.off('message',onMessage);
    controller.off('adapterDisconnected',disconnected);
    await controller.stop().catch(() => {});
  }};
}
