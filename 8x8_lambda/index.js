const AWS = require('aws-sdk');

const ICONS_TABLE_NAME              =  "8x8_icons";
const DISPLAY_CONFIG_REF_TABLE_NAME =  "8x8_config";

const TABLE_CONFIG_ICONREF_KEY      = 'iconRef'
const ICONS_TABLE_KEY               = 'name'   // 8x8_icons partition key (string == item's name)

const dynamo = new AWS.DynamoDB.DocumentClient({region: 'us-west-2'});

const getConfigValue = async (configProp) => {
  const params = {
    TableName : DISPLAY_CONFIG_REF_TABLE_NAME,
    Key: {
      prop: configProp
    }
  }
  let data = await dynamo.get(params).promise()

  return data.Item.value
}

// Fetch a raw icon (plain JSON; DocumentClient unwraps DynamoDB typing) from 8x8_icons by name.
const getIcon = async (name) => {
  const params = {
    TableName: ICONS_TABLE_NAME,
    Key: {
      [ICONS_TABLE_KEY]: name
    }
  }
  const data = await dynamo.get(params).promise()
  // The icon object is stored under the item's `value` attribute (same as 8x8_config).
  return data.Item ? data.Item.value : null
}

const ESP_FRAME_CAP = 120;  // max frames sent to the device (matches firmware MAX_FRAMES)

// --- Compact device payload (RGBA floats -> hex, serpentine applied, delays included) ---------
const floatToByteHex = (c) => {
  // Round to nearest (matches the "rrggbb" storage format + the MM renderer); off by <=1/255.
  const v = Math.max(0, Math.min(255, Math.round(c * 255)));
  const h = v.toString(16);
  return h.length === 1 ? '0' + h : h;
};
// A stored pixel is either the optimized "rrggbb" hex string (off pixel = null), or a legacy
// [r,g,b,a] float quad 0..1 (off = alpha <= 0). Normalise both to a 6-char hex token.
const pixelToHex = (px) => {
  if (typeof px === 'string') return px;           // optimized storage: already "rrggbb"
  if (px == null || px[3] <= 0) return '000000';   // off pixel (null, or legacy alpha<=0)
  return floatToByteHex(px[0]) + floatToByteHex(px[1]) + floatToByteHex(px[2]);
};

// One 8x8 RGBA frame -> 64 space-separated hex tokens in physical LED order. Even rows are
// reversed to match the serpentine wiring (the device fills LEDs linearly, no mapping needed).
const frameToHex = (frame) => {
  const tokens = [];
  frame.forEach((row, r) => {
    const cells = (r % 2 === 0) ? row.slice().reverse() : row;
    cells.forEach((px) => tokens.push(pixelToHex(px)));
  });
  return tokens.join(' ');
};

// Icon object -> "<n>\n<delaysCSV>\n<frame0 hex>\n<frame1 hex>...". Truncated to ESP_FRAME_CAP.
const toEspPayload = (icon) => {
  const icons  = (icon && icon.body && icon.body.icons)  || [];
  const delays = (icon && icon.body && icon.body.delays) || [];
  const n = Math.min(icons.length, ESP_FRAME_CAP);
  const outDelays = [];
  const frames = [];
  for (let f = 0; f < n; f++) {
    frames.push(frameToHex(icons[f]));
    outDelays.push((delays[f] != null && delays[f] > 0) ? delays[f] : 100);
  }
  return `${n}\n${outDelays.join(',')}\n${frames.join('\n')}`;
};

// The current iconRef may be stored as a bare name ("head") or as JSON like {"iconRef":"head"}.
const resolveIconRefName = (iconRef) => {
  if (iconRef == null) return null;
  try {
    const parsed = JSON.parse(iconRef);
    return (parsed && parsed.iconRef != null) ? parsed.iconRef : iconRef;
  } catch (e) {
    return iconRef;
  }
}

// "Off" is stored in 8x8_config as {"power":"off"} (vs {"iconRef":name}). Detect it so the
// device/browser get a blank frame instead of resolving a (non-existent) icon name.
const isPoweredOff = (storedRef) => {
  if (storedRef == null) return false;
  try {
    const parsed = JSON.parse(storedRef);
    return !!(parsed && parsed.power === 'off');
  } catch (e) {
    return false;
  }
}

// A single all-off 8x8 frame ([0,0,0,0] renders black — see pixelToHex). Served while the panel
// is switched off: the ESP re-downloads on the ref change and plays this one black frame.
const OFF_FRAME = Array.from({ length: 8 }, () => Array.from({ length: 8 }, () => [0, 0, 0, 0]));
const OFF_ICON  = { name: '__off__', isAnimation: false, body: { icons: [OFF_FRAME], delays: [100] } };

const updateDisplayedIcon = async (icon) => {
  const params = {
    TableName: DISPLAY_CONFIG_REF_TABLE_NAME,
    Key: {
      prop: 'iconRef'
    },
    UpdateExpression: 'set #value = :r',
    ExpressionAttributeNames: {
      '#value': 'value'
    },
    ExpressionAttributeValues: {
      ':r': icon,
    },
  };

  const result = await dynamo.update(params).promise();

  return result
}

exports.handler = async (event, context) => {
    let body;
    let statusCode = '200';
    const headers = {
      'Content-Type': 'application/json',
    };

    try {
      switch (event.httpMethod) {
        case 'POST':
          const requestBody = JSON.parse(event.body);

          // Remote power off/on. The current icon name is remembered here (in 8x8_config), so a
          // client can switch the panel on without knowing the last icon.
          if (requestBody?.power === 'off') {
            // Preserve the currently-displayed icon name inside the off state, then blank out
            // (the GET paths below serve a blank frame while power === 'off').
            const name = resolveIconRefName(await getConfigValue('iconRef'))
            await updateDisplayedIcon(JSON.stringify({ power: 'off', iconRef: name }))
            break;
          }
          if (requestBody?.power === 'on') {
            // Restore the remembered icon with power back on. The device re-downloads it on its
            // next poll (ref string changes from the off sentinel back to the on icon ref).
            const name = resolveIconRefName(await getConfigValue('iconRef'))
            if (name != null) {
              await updateDisplayedIcon(JSON.stringify({ power: 'on', iconRef: name }))
            }
            break;
          }

          if (requestBody?.iconRef == null || requestBody.iconRef.length > 100) {
            return {
              statusCode: 400,
              body: JSON.stringify({ message: 'Invalid request. ' + requestBody }),
              headers,
            };
          }

          // Trim stray whitespace and verify the icon actually exists before storing the ref,
          // so a picker selection that isn't in 8x8_icons can't set a "ghost" current icon.
          const refName = String(requestBody.iconRef).trim();
          if ((await getIcon(refName)) == null) {
            return {
              statusCode: 404,
              body: JSON.stringify({ message: `Icon not found: ${refName}` }),
              headers,
            };
          }

          // Update the remembered icon but KEEP the current power state: pushing a new image
          // while the panel is off must not switch it on (it just changes what will show when it
          // is next turned on). The config always carries an explicit power state.
          const currentlyOff = isPoweredOff(await getConfigValue('iconRef'))
          await updateDisplayedIcon(JSON.stringify({ power: currentlyOff ? 'off' : 'on', iconRef: refName }))

          break;

        case 'GET':

          const qs = event?.queryStringParameters || {};

          if (qs.icon != null) {
            // Fetch a specific raw icon by name from 8x8_icons.
            const iconItem = await getIcon(qs.icon)
            if (iconItem == null) {
              return { statusCode: 404, body: JSON.stringify({ message: `Icon not found: ${qs.icon}` }), headers };
            }
            body = JSON.stringify(iconItem)
          } else if (qs.current != null) {
            // Resolve the current icon.
            //   ?current=esp -> compact hex payload (device); otherwise -> raw JSON (browser).
            const storedRef = await getConfigValue('iconRef')
            const off = isPoweredOff(storedRef)
            const name = resolveIconRefName(storedRef)
            const iconItem = name != null ? await getIcon(name) : null

            if (qs.current === 'esp') {
              // Device: blank frame while off (physical panel goes dark), else the real icon.
              if (off) { body = toEspPayload(OFF_ICON); break; }
              if (iconItem == null) {
                return { statusCode: 404, body: JSON.stringify({ message: `Current icon not found: ${name}` }), headers };
              }
              body = toEspPayload(iconItem)
            } else {
              // Browser: always return the real icon so the UI can show it (dimmed/frozen when
              // off); `poweredOff` tells the UI which treatment to apply. Fall back to the blank
              // icon only if there's nothing to resolve.
              const icon = iconItem != null ? iconItem : OFF_ICON
              body = JSON.stringify({ ...icon, poweredOff: off })
            }
          } else {
            // Browser/default: return the stored config value (the icon name/ref).
            body = await getConfigValue('iconRef')
          }

          break;
        default:
          throw new Error(`Unsupported method "${event.httpMethod}"`);
      }
    } catch (err) {
      statusCode = '400';
      body = err.message;
    } 

  return {
    statusCode,
    body,
    headers
  };
};
