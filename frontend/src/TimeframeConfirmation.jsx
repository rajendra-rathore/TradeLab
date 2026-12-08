import React from 'react';

export const confirmationDefaults = { confirmationEnabled: false, confirmationTimeframe: 60 };

export default function TimeframeConfirmation({ config, setConfig }) {
  return (
    <div className="timeframe-confirmation">
      <label className="reentry-control">
        <input name="confirmationEnabled" type="checkbox" checked={config.confirmationEnabled}
          onChange={event => setConfig({ ...config, confirmationEnabled: event.target.checked })} />
        Confirm on a second timeframe
      </label>
      {config.confirmationEnabled && <label>Confirmation timeframe (minutes, in-progress candle)
        <input name="confirmationTimeframe" type="number" required min="1" max="375"
          value={config.confirmationTimeframe}
          onChange={event => setConfig({ ...config, confirmationTimeframe: event.target.value })} />
      </label>}
    </div>
  );
}

