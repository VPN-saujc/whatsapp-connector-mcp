'use strict';
function classify(error){
 const message=String(error?.message||'');
 if(/^audio_conversion_(timeout|too_large|unavailable|failed)$/.test(message))return message;
 if(message==='timeout')return 'transport_timeout';
 if(message==='no_acknowledgement')return 'message_id_missing';
 if(/Data passed to getter must include an id property/.test(message))return 'media_model_id_collision';
 if(/upload failed|media entry was not created/i.test(message))return 'media_upload_failed';
 if(/Target closed|Session closed|Connection closed|Protocol error|Execution context was destroyed/i.test(message))return 'browser_transport_error';
 return 'transport_error';
}
module.exports={classify};
