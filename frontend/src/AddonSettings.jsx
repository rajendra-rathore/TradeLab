import React from 'react';

export const addonDefaults = {
  addonEnabled: false, addonLots: 5, addonTriggerPct: 30, addonStopPct: 40, addonTargetPct: 80,
};

export default function AddonSettings({ config, setConfig }) {
  const fields = [
    ['addonLots', 'Additional lots', 1, 10000, 1],
    ['addonTriggerPct', 'Premium drop trigger (%)', 0.01, 99.99, 0.01],
    ['addonStopPct', 'Add-on stop loss (%)', 0.01, 10000, 0.01],
    ['addonTargetPct', 'Add-on target (%)', 0.01, 99.99, 0.01],
  ];
  return <div className="addon-settings">
    <label className="reentry-control">
      <input name="addonEnabled" type="checkbox" checked={config.addonEnabled}
        onChange={event => setConfig({ ...config, addonEnabled: event.target.checked })} />
      Add lots once after a favorable move
    </label>
    {config.addonEnabled && <div className="addon-fields">
      {fields.map(([name, label, min, max, step]) => <label key={name}>{label}
        <input name={name} type="number" required {...{ min, max, step }} value={config[name]}
          onChange={event => setConfig({ ...config, [name]: event.target.value })} />
      </label>)}
    </div>}
  </div>;
}

