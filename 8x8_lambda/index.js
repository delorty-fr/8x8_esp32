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
  const v = Math.max(0, Math.min(255, Math.floor(c * 255)));
  const h = v.toString(16);
  return h.length === 1 ? '0' + h : h;
};
const pixelToHex = (px) => (px && px[3] <= 0)
  ? '000000'
  : floatToByteHex(px[0]) + floatToByteHex(px[1]) + floatToByteHex(px[2]);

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

          await updateDisplayedIcon(JSON.stringify({ iconRef: refName }))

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
            // Resolve the current iconRef name, then return its icon.
            //   ?current=esp -> compact hex payload (device); otherwise -> raw JSON (browser).
            const name = resolveIconRefName(await getConfigValue('iconRef'))
            const iconItem = name != null ? await getIcon(name) : null
            if (iconItem == null) {
              return { statusCode: 404, body: JSON.stringify({ message: `Current icon not found: ${name}` }), headers };
            }
            body = (qs.current === 'esp') ? toEspPayload(iconItem) : JSON.stringify(iconItem)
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
