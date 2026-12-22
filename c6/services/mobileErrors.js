const messages={
 NUMBER_LOAN_UNAVAILABLE:['Your selected number is saved. Checkout is unavailable until the number can be claimed.','Tu número sigue seleccionado. Podrás continuar cuando esté disponible.'],
 NUMBER_SELECTION_REQUIRED:['Choose which number clients will call before reviewing payment.','Elige el número al que llamarán tus clientes antes de revisar el pago.'],
 FORWARDING_SUPPORT_EXPIRED:['Check support again for the saved business line and SIM.','Vuelve a comprobar la compatibilidad de la línea comercial y la SIM guardadas.'],
 ANSWERING_RESUME_BLOCKED:['Answering cannot resume yet. Review the listed restrictions.','Todavía no se pueden reanudar las respuestas. Revisa las restricciones indicadas.'],
 ANSWERING_STATE_CHANGED:['Answering settings changed. Refresh before confirming again.','La configuración de respuestas cambió. Actualiza antes de volver a confirmar.'],
 ANSWERING_STATUS_UNAVAILABLE:['Answering status could not be verified. Try again later.','No se pudo verificar el estado de las respuestas. Inténtalo más tarde.'],
 ANSWERING_BUSINESS_FORBIDDEN:['Select your own business to change answering.','Selecciona tu propio negocio para cambiar las respuestas.'],
 INVALID_ANSWERING_REQUEST:['Check the answering request and try again.','Revisa la solicitud de respuestas e inténtalo de nuevo.'],
 AUTH_INVALID_CREDENTIALS:['Check your email and password.','Revise su correo electrónico y contraseña.'],
 ACCOUNT_EXISTS:['An account already exists for this email. Please sign in.','Ya existe una cuenta con este correo electrónico. Inicie sesión.'],
 INVALID_ACCOUNT_DETAILS:['Check your name, email and password.','Revise su nombre, correo electrónico y contraseña.'],
 OWNER_ACCOUNT_REQUIRED:['This action requires the business owner.','Esta acción requiere al propietario del negocio.'],
 FORWARDING_STRATEGY_REQUIRED:['This action applies only to an existing-number forwarding setup.','Esta acción solo corresponde a la configuración de desvío de un número existente.'],
 PHONE_STRATEGY_CHANGE_REQUIRES_SUPPORT:['Contact support before changing your saved phone setup.','Contacte con soporte antes de cambiar su configuración telefónica guardada.'],
 PAYMENT_REQUIRED:['Review your subscription to continue.','Revise su suscripción para continuar.'],
 BILLING_RECONCILIATION_REQUIRED:['Your billing status needs review. Check its status before retrying.','Su estado de facturación necesita revisión. Consulte el estado antes de reintentarlo.'],
 INVALID_ARGUMENTS:['Check the information and try again.','Revise la información e inténtelo de nuevo.']};
export function mobileErrorBody(code,language){const locale=String(language||'').toLowerCase().startsWith('es')?'es':'en',fallback=['Unable to complete this action. Check its status before retrying.','No se pudo completar esta acción. Consulte su estado antes de reintentarlo.'];return {code,reasonCode:code,locale,message:(messages[code]||fallback)[locale==='es'?1:0]};}
