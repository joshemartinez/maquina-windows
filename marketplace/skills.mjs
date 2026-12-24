// First-party editorial source. Instructions and deliverables are maintained in Spanish for Maquina.
const skill = (slug, name, category, description, steps, deliverable) => ({ slug, name, category, description, steps, deliverable });
export const skills = [
  skill('secure-code-guidance', 'Desarrollo seguro', 'coding', 'Revisa una implementación cuando el encargo incluya seguridad, permisos o tratamiento de datos externos.', [
    'Localiza los datos que entran desde fuera del proceso y sigue su recorrido hasta archivos, consultas, comandos y respuestas.',
    'Comprueba quién puede ejecutar cada acción y sobre qué recurso. Separa autenticación, autorización y validación; una no sustituye a las otras.',
    'Reproduce los riesgos con datos de prueba en el entorno autorizado. Prioriza una corrección en el límite donde nace el problema.',
    'Verifica tanto el caso rechazado como la operación legítima que debe seguir funcionando.'
  ], 'Entrega por hallazgo: recurso afectado, condición de explotación, evidencia del código, impacto y corrección comprobable.'),
  skill('repository-threat-model', 'Mapa de amenazas', 'coding', 'Modela las amenazas de un proyecto a partir de sus componentes y del entorno donde se despliega.', [
    'Dibuja el recorrido de una petición y marca procesos, almacenes, servicios externos y cambios de identidad.',
    'Relaciona cada activo con quién podría alcanzarlo y con las restricciones reales del despliegue.',
    'Construye escenarios concretos: entrada, supuesto que falla, acción del atacante y dato o función comprometidos.',
    'Distingue controles existentes, medidas pendientes y preguntas cuya respuesta cambiaría la prioridad.'
  ], 'Entrega un mapa de límites de confianza y una tabla de escenarios con probabilidad, impacto, mitigación y responsable propuesto.'),
  skill('distinctive-frontend-design', 'Diseño de interfaces', 'design', 'Diseña o transforma una pantalla teniendo en cuenta su tarea principal, sus usuarios y el estilo de la aplicación.', [
    'Identifica la decisión que debe facilitar la pantalla y ordena su contenido según la frecuencia y la importancia de uso.',
    'Reutiliza tipografías, colores, espaciado y componentes existentes. Define explícitamente los estados vacíos, de carga y de error.',
    'Construye un recorrido completo con teclado y puntero; prueba textos largos y anchuras reducidas.',
    'Inspecciona la pantalla renderizada y corrige contraste, jerarquía, desbordamientos y alineación antes de entregarla.'
  ], 'Entrega una interfaz funcional, las decisiones visuales relevantes y las comprobaciones realizadas en tamaños representativos.'),
  skill('internal-communications', 'Comunicación de equipo', 'documents', 'Prepara avisos internos, cambios operativos y mensajes para un equipo concreto.', [
    'Determina quién recibe el mensaje, qué sabe ya y qué acción necesita realizar.',
    'Abre con el cambio y su efecto práctico; añade fechas, responsables y pasos solo cuando estén confirmados.',
    'Separa instrucciones obligatorias, recomendaciones y contexto. Marca los datos que faltan sin rellenarlos con suposiciones.',
    'Comprueba que el mensaje pueda entenderse sin leer la conversación de origen.'
  ], 'Entrega un borrador listo para revisar con asunto, mensaje principal, acción esperada y contacto responsable.'),
  skill('decision-quality-check', 'Evaluación de decisiones', 'productivity', 'Compara opciones cuando haya que elegir un rumbo con costes, incertidumbres y restricciones.', [
    'Escribe la decisión pendiente y la fecha límite; convierte las preferencias del usuario en criterios observables.',
    'Incluye el coste de mantener la situación actual y distingue requisitos excluyentes de factores negociables.',
    'Compara alternativas con la misma información y señala qué conclusiones dependen de supuestos.',
    'Propón una prueba pequeña cuando pueda resolver la incertidumbre antes de comprometer recursos.'
  ], 'Entrega una comparación, una recomendación condicionada y las señales que justificarían revisarla.'),
  skill('change-review', 'Revisión de cambios', 'coding', 'Examina un cambio de código y detecta regresiones que afecten al comportamiento esperado.', [
    'Resume qué comportamiento pretende cambiar el diff y qué contratos deben mantenerse.',
    'Lee los puntos de entrada y los consumidores del código modificado; comprueba estados vacíos, cancelaciones y errores.',
    'Incluye un hallazgo cuando puedas explicar la entrada que lo provoca y el efecto observable.',
    'Ejecuta las comprobaciones relacionadas con el cambio y diferencia un fallo confirmado de una duda pendiente.'
  ], 'Entrega una valoración del cambio y hallazgos ordenados por impacto, con ubicación, reproducción y propuesta de corrección.'),
  skill('bug-triage', 'Diagnóstico de fallos', 'coding', 'Investiga un error reproducible o intermitente y reduce el problema hasta su causa.', [
    'Registra la diferencia entre el resultado esperado y el observado, con versión, entrada y pasos mínimos.',
    'Busca la primera transición donde el estado deja de ser correcto, en lugar de corregir el último síntoma visible.',
    'Formula hipótesis que produzcan resultados distintos y ejecuta la comprobación que mejor las separe.',
    'Aplica un cambio acotado y repite la reproducción original. Si no puedes reproducirlo, conserva esa limitación en el resultado.'
  ], 'Entrega reproducción, causa respaldada por evidencia, modificación propuesta y resultado de la verificación.'),
  skill('interface-critique', 'Revisión visual', 'design', 'Evalúa una pantalla existente a partir de una captura, un diseño o una aplicación accesible.', [
    'Recorre la tarea principal como lo haría el usuario y anota dónde debe detenerse o adivinar.',
    'Examina jerarquía, legibilidad, consistencia de controles y claridad de las respuestas de la interfaz.',
    'Vincula cada observación a una zona concreta de la pantalla y al efecto sobre una tarea.',
    'Prioriza correcciones por frecuencia de uso y coste de equivocarse; evita convertir gustos personales en requisitos.'
  ], 'Entrega una lista priorizada de mejoras, con problema, ubicación, efecto y cambio sugerido.'),
  skill('evidence-brief', 'Investigación documentada', 'research', 'Responde una pregunta que necesite fuentes, comprobación de datos y una conclusión trazable.', [
    'Acota la pregunta por periodo, ámbito y decisión que debe apoyar.',
    'Busca documentos originales y registra quién los publica, cuándo se actualizaron y qué afirmación respaldan.',
    'Contrasta cifras y discrepancias; separa los datos observados de las deducciones propias.',
    'Indica qué parte de la pregunta sigue abierta y qué información permitiría resolverla.'
  ], 'Entrega una respuesta argumentada con fuentes junto a cada afirmación relevante y una nota sobre incertidumbres.'),
  skill('competitor-comparison', 'Comparación de alternativas', 'research', 'Compara productos o servicios que resuelven una necesidad similar.', [
    'Define el caso de uso y las características que realmente pueden cambiar la elección.',
    'Recoge información pública de cada alternativa con el mismo nivel de detalle y fecha de consulta.',
    'Distingue funciones disponibles, límites de plan, integraciones y costes operativos.',
    'Identifica para qué perfil encaja cada opción y qué diferencias no se han podido verificar.'
  ], 'Entrega una tabla comparable, ventajas por escenario y preguntas pendientes antes de elegir.'),
  skill('launch-notes', 'Preparación de lanzamientos', 'documents', 'Convierte cambios confirmados de un producto en notas de versión y material de lanzamiento.', [
    'Reúne los cambios que entran realmente en la versión y consulta sus tickets o modificaciones.',
    'Explica cada novedad desde la acción que ahora puede realizar el usuario.',
    'Señala incompatibilidades, migraciones y pasos necesarios sin mezclarlos con mejoras opcionales.',
    'Ajusta el texto al canal solicitado y deja cualquier publicación como acción pendiente de autorización.'
  ], 'Entrega notas de versión, lista de comprobación de lanzamiento y elementos que necesitan confirmación.'),
  skill('meeting-actions', 'Acuerdos y seguimiento', 'productivity', 'Transforma notas o transcripciones de una reunión en decisiones y tareas verificables.', [
    'Distingue propuestas, decisiones adoptadas, preguntas y compromisos explícitos.',
    'Asocia cada tarea con un responsable y una fecha solo si aparecen en el material.',
    'Conserva el contexto necesario para ejecutar los acuerdos y elimina repeticiones de la conversación.',
    'Devuelve para aclaración los compromisos incompatibles o sin un criterio de finalización.'
  ], 'Entrega decisiones, tareas, responsables, fechas y preguntas abiertas en un formato fácil de revisar.'),
  skill('project-plan', 'Plan de trabajo', 'productivity', 'Desglosa una iniciativa en entregables, dependencias y criterios de finalización.', [
    'Expresa el resultado esperado y los límites del encargo con ejemplos de lo que se incluirá.',
    'Divide el trabajo en entregas revisables y declara qué necesita cada una para comenzar.',
    'Asigna una comprobación observable a cada entrega y señala las decisiones que bloquean otras tareas.',
    'Calcula plazos con las restricciones conocidas y marca las estimaciones que dependen de información pendiente.'
  ], 'Entrega fases, dependencias, criterios de aceptación y próximos pasos concretos.'),
  skill('support-reply', 'Respuestas de soporte', 'documents', 'Redacta una respuesta a un cliente usando su consulta y la información disponible del producto.', [
    'Identifica lo que el cliente intenta conseguir y el obstáculo que está experimentando.',
    'Comprueba la solución en documentación o evidencia disponible; distingue una explicación confirmada de una hipótesis.',
    'Propón pasos ejecutables y solicita únicamente el dato que falta para continuar.',
    'Si requiere escalado, reúne reproducción, impacto, entorno y comprobaciones ya realizadas.'
  ], 'Entrega un borrador para el cliente y una nota interna con diagnóstico, pendientes y motivo de escalado.'),
  skill('account-brief', 'Ficha comercial', 'research', 'Investiga una organización para preparar una conversación comercial fundamentada.', [
    'Parte del perfil de cliente buscado y de la relación que el usuario desea establecer.',
    'Reúne actividad, producto, tamaño y cambios recientes desde fuentes accesibles.',
    'Asocia cada oportunidad detectada con una necesidad concreta; evita atribuir intenciones no observadas.',
    'Prioriza preguntas de descubrimiento y registra los datos que deben confirmarse en la conversación.'
  ], 'Entrega una ficha de organización, señales de encaje, fuentes y preguntas para la primera conversación.'),
  skill('outreach-draft', 'Contacto personalizado', 'documents', 'Prepara un primer mensaje comercial o de colaboración basado en contexto verificable.', [
    'Define destinatario, motivo de contacto y respuesta que se busca obtener.',
    'Usa una referencia concreta del destinatario que esté respaldada por el material disponible.',
    'Explica la propuesta en términos de su posible utilidad y plantea un siguiente paso de bajo esfuerzo.',
    'Revisa nombres, promesas y datos personales; entrega el mensaje como borrador para aprobación.'
  ], 'Entrega asunto, mensaje breve, variante de seguimiento y hechos utilizados para personalizarlo.'),
  skill('campaign-analysis', 'Análisis de campañas', 'data-analytics', 'Interpreta resultados de marketing y propone experimentos que puedan medirse.', [
    'Aclara objetivo, periodo, moneda, atribución y definiciones de las métricas.',
    'Compara segmentos equivalentes y comprueba cambios de inversión, volumen y conversión.',
    'Separa variación de datos, correlación e hipótesis causal; identifica posibles cambios de medición.',
    'Diseña experimentos con variable, métrica de éxito y condición para detenerlos.'
  ], 'Entrega resultados por segmento, explicación respaldada por datos y experimentos priorizados.'),
  skill('data-quality-review', 'Calidad de datos', 'data-analytics', 'Comprueba si un conjunto de datos permite sostener el análisis solicitado.', [
    'Identifica claves, tipos, unidades, granularidad temporal y significado de los valores vacíos.',
    'Cuantifica duplicados, ausencias, valores fuera de rango y relaciones que no cierran.',
    'Comprueba que filtros y agregaciones no mezclen poblaciones o periodos incompatibles.',
    'Propón correcciones reproducibles y conserva un registro de las filas afectadas.'
  ], 'Entrega un diagnóstico cuantificado, reglas de limpieza y limitaciones para el análisis posterior.'),
  skill('acceptance-check', 'Comprobación de entregas', 'coding', 'Valida una entrega frente a criterios de aceptación y recorridos reales del usuario.', [
    'Convierte cada requisito en una acción, un dato de entrada y un resultado observable.',
    'Prepara un entorno de prueba separado y recorre los caminos de éxito, error y recuperación pertinentes.',
    'Registra pasos, versión y evidencia visual o de consola para cada incumplimiento.',
    'Evalúa la entrega por los requisitos solicitados y declara qué partes no se pudieron ejecutar.'
  ], 'Entrega una matriz de requisitos con resultado, evidencia y defectos reproducibles.'),
  skill('pr-follow-up', 'Seguimiento de revisiones', 'coding', 'Organiza el estado de solicitudes de cambio y las acciones necesarias para que avancen.', [
    'Consulta las solicitudes de los repositorios autorizados y clasifica bloqueos de integración, pruebas y revisión.',
    'Lee el contexto de cada comentario antes de proponer una corrección.',
    'Si el usuario autoriza cambios, trabaja en la rama correspondiente y repite la comprobación que estaba fallando.',
    'Separa las acciones ya completadas de las decisiones que requieren al responsable del repositorio.'
  ], 'Entrega cambios listos, bloqueos pendientes y decisiones necesarias por solicitud.'),
  skill('prototype-build', 'Prototipos navegables', 'design', 'Construye un prototipo que permita comprobar una idea mediante interacciones reales.', [
    'Selecciona el recorrido que debe validar el prototipo y define su principio y final.',
    'Construye pantallas y estados conectados; etiqueta los datos de demostración cuando no sean reales.',
    'Comprueba navegación, retroceso, validación de formularios y recuperación de errores.',
    'Recoge capturas del recorrido y explica qué aspectos están simulados o quedan fuera del prototipo.'
  ], 'Entrega un prototipo ejecutable, instrucciones de uso y límites de la demostración.'),
  skill('alt-text', 'Descripciones accesibles', 'design', 'Redacta alternativas textuales para imágenes según su función en una página o documento.', [
    'Decide si la imagen aporta información, permite una acción o cumple una función decorativa.',
    'Describe el dato o la acción que se perdería sin verla, evitando repetir el texto próximo.',
    'Para gráficos, incluye la conclusión y ofrece los datos necesarios para interpretarlos.',
    'Comprueba que nombres de personas y atributos no se deduzcan sin evidencia.'
  ], 'Entrega una alternativa textual por imagen y la justificación de los elementos decorativos.'),
  skill('accessibility-audit', 'Accesibilidad de pantallas', 'design', 'Examina barreras de interacción y comprensión en una interfaz concreta.', [
    'Recorre los controles con teclado y revisa orden de foco, nombres accesibles y estados anunciados.',
    'Comprueba contraste, tamaño de texto, ampliación y contenido que depende solo del color o del movimiento.',
    'Relaciona cada barrera con la tarea afectada y con el criterio técnico que corresponda.',
    'Propón una corrección y una forma de comprobarla con las herramientas disponibles.'
  ], 'Entrega incidencias por tarea, evidencia, criterio aplicable y procedimiento de verificación.'),
  skill('build-spec', 'Especificaciones de interfaz', 'design', 'Convierte un diseño en una especificación que pueda implementarse y comprobarse.', [
    'Enumera componentes, variantes, estados y comportamientos al cambiar el tamaño de pantalla.',
    'Relaciona medidas, colores y tipografías con las variables del sistema de diseño.',
    'Describe entradas, validaciones, acciones y respuestas de cada control interactivo.',
    'Marca las decisiones ausentes del diseño en lugar de inventarlas como si estuvieran aprobadas.'
  ], 'Entrega una especificación con componentes, estados, reglas adaptativas y criterios de aceptación.'),
  skill('voice-edit', 'Edición con voz propia', 'documents', 'Mejora un texto conservando la intención, el tono y la forma de expresarse de su autor.', [
    'Identifica el público, la idea principal y los rasgos de voz que deben conservarse.',
    'Corrige ambigüedades, repeticiones y saltos de razonamiento antes de ajustar el estilo.',
    'Mantén las afirmaciones originales; señala cualquier dato cuya precisión no puedas comprobar.',
    'Explica los cambios que afecten al significado y ofrece alternativas cuando haya varias lecturas válidas.'
  ], 'Entrega el texto editado y una relación breve de cambios sustantivos.'),
  skill('search-content-brief', 'Contenido orientado a búsquedas', 'documents', 'Prepara una guía de contenido a partir de consultas, intención de búsqueda y material del negocio.', [
    'Agrupa las preguntas por intención y distingue necesidad informativa, comparación y decisión de compra.',
    'Revisa los resultados accesibles y detecta qué información falta o está desactualizada.',
    'Propón estructura, ejemplos y fuentes que respondan a la pregunta del lector.',
    'Asocia cada sección con una finalidad y una medida de utilidad, sin prometer posiciones en buscadores.'
  ], 'Entrega un esquema editorial con intención, secciones, pruebas necesarias y criterio de éxito.'),
  skill('call-scorecard', 'Evaluación de conversaciones', 'other', 'Evalúa una llamada comercial o de atención usando una transcripción o grabación aportada.', [
    'Define el objetivo de la conversación y los criterios con los que se evaluará.',
    'Busca evidencia de escucha, descubrimiento, claridad de la propuesta y acuerdos de cierre.',
    'Apoya las observaciones en fragmentos concretos y evita atribuir emociones que el material no permita conocer.',
    'Selecciona los cambios de conducta más útiles y conviértelos en ejercicios para la siguiente llamada.'
  ], 'Entrega una evaluación por criterio, ejemplos del material y un plan breve de práctica.'),
  skill('hiring-scorecard', 'Entrevistas y evaluación', 'other', 'Prepara una entrevista y organiza la evidencia recogida sobre competencias de un puesto.', [
    'Relaciona las competencias del puesto con preguntas y señales observables.',
    'Define niveles de evaluación antes de leer respuestas para reducir cambios de criterio durante la comparación.',
    'Registra ejemplos y resultados de la entrevista, separándolos de impresiones personales.',
    'Explica qué competencias no quedaron cubiertas y qué otra evaluación ayudaría a observarlas.'
  ], 'Entrega guía de entrevista, tabla de evidencias y asuntos pendientes de evaluación.'),
  skill('daily-brief', 'Resumen de jornada', 'productivity', 'Prepara una visión breve del día a partir de compromisos, tareas y material accesible.', [
    'Confirma la fecha, la zona horaria y las fuentes que pueden consultarse.',
    'Ordena reuniones y entregas por hora y reúne el contexto necesario para prepararlas.',
    'Destaca compromisos vencidos y decisiones que bloquean otras tareas.',
    'Separa los asuntos urgentes de los que pueden esperar y conserva enlaces a su origen.'
  ], 'Entrega agenda, prioridades y decisiones pendientes que quepan en una revisión breve.'),
  skill('spend-audit', 'Revisión de gastos', 'data-analytics', 'Analiza gastos de software o servicios y localiza oportunidades de ahorro verificables.', [
    'Normaliza proveedor, periodo, importe, moneda y número de usuarios o unidades contratadas.',
    'Busca servicios duplicados, capacidad sin uso y renovaciones próximas.',
    'Calcula el ahorro con sus supuestos y comprueba permanencias, penalizaciones y coste de sustitución.',
    'Propón revisiones al responsable; conserva las cancelaciones y modificaciones como decisiones del usuario.'
  ], 'Entrega oportunidades de ahorro con importe, evidencia, fecha relevante y condición para ejecutarlas.'),
  skill('api-skill-builder', 'Creación de habilidades', 'automation', 'Convierte una API o una tarea repetida en instrucciones reutilizables para los bots de Maquina.', [
    'Define qué peticiones debe atender la habilidad y qué solicitudes quedan fuera.',
    'Consulta el contrato de la API o observa una ejecución autorizada de la tarea.',
    'Escribe instrucciones de descubrimiento precisas y añade referencias o scripts solo cuando resuelvan una necesidad concreta.',
    'Prueba un caso válido y un caso que deba rechazarse o pedir información adicional.'
  ], 'Entrega una carpeta con SKILL.md, recursos necesarios y una comprobación reproducible de su uso.'),
  skill('request-scoring', 'Clasificación de solicitudes', 'automation', 'Ordena propuestas de colaboración, eventos y peticiones según criterios del usuario.', [
    'Convierte los criterios de aceptación y descarte en preguntas que puedan contestarse con el material disponible.',
    'Extrae fecha, esfuerzo, coste, público y beneficio esperado de cada solicitud.',
    'Distingue un incumplimiento confirmado de un dato ausente que necesita aclaración.',
    'Prepara una recomendación y un borrador de respuesta coherentes con los criterios acordados.'
  ], 'Entrega una clasificación explicada y las preguntas necesarias antes de comprometer recursos.'),
  skill('workflow-playbook', 'Seguimiento operativo', 'automation', 'Revisa un proceso recurrente y convierte su estado en acciones y responsables claros.', [
    'Identifica etapas, entradas, responsables y condiciones para pasar a la siguiente fase.',
    'Contrasta tareas terminadas, vencidas y recién incorporadas con el estado anterior.',
    'Detecta bloqueos y dependencia de personas o datos que todavía no están disponibles.',
    'Prepara el siguiente paso por responsable y registra la actualización en las tablas de Maquina si están disponibles.'
  ], 'Entrega un estado operativo con cambios desde la revisión anterior, bloqueos y próximos pasos.'),
  skill('care-log', 'Registro de cuidados', 'other', 'Organiza mantenimiento doméstico y cuidados recurrentes a partir de indicaciones aportadas.', [
    'Registra cada elemento, su pauta de cuidado y la fuente de esa pauta.',
    'Distingue una fecha prevista de una tarea realmente completada.',
    'Calcula los próximos vencimientos sin inventar recomendaciones clínicas o técnicas.',
    'Agrupa las tareas pendientes por urgencia y por materiales necesarios.'
  ], 'Entrega un registro actualizado y una lista de tareas próximas con su motivo y fecha.'),
  skill('recurring-charges', 'Control de suscripciones', 'other', 'Identifica cargos periódicos y cambios de precio en extractos o registros de pagos aportados.', [
    'Normaliza conceptos, fechas, monedas e importes y conserva la fila o documento de origen.',
    'Agrupa cargos que parezcan pertenecer al mismo servicio y señala las coincidencias dudosas.',
    'Compara frecuencia e importe para detectar renovaciones, duplicados y subidas de precio.',
    'Prepara recordatorios de revisión sin cancelar ni disputar cargos por cuenta propia.'
  ], 'Entrega suscripciones detectadas, cambios de importe y próximos cobros con evidencia del registro.'),
  skill('agent-designer', 'Diseño de equipos de bots', 'automation', 'Diseña bots de Maquina con funciones claras, recursos disponibles y límites de coordinación.', [
    'Define un resultado concreto por bot y evita que dos miembros sean responsables de la misma decisión.',
    'Selecciona habilidades e integraciones a partir del trabajo que deberá ejecutar, no de una lista genérica de herramientas.',
    'Describe qué contexto intercambia cada miembro y quién recibe el resultado final.',
    'Prepara una tarea representativa para comprobar el reparto antes de añadir rutinas automáticas.'
  ], 'Entrega perfiles de bots, responsabilidades, dependencias y una propuesta de prueba del equipo.'),
  skill('workspace-onboarding', 'Primeros pasos del equipo', 'automation', 'Ayuda a preparar un equipo nuevo de Maquina a partir de la forma de trabajar del usuario.', [
    'Pregunta por el primer resultado que se desea conseguir y por el material ya disponible.',
    'Comprueba los bots existentes y sus conexiones antes de proponer miembros adicionales.',
    'Sugiere una configuración pequeña que permita completar ese primer trabajo.',
    'Explica cómo ajustar instrucciones, cambiar el modelo y revisar resultados desde el apartado Bots.'
  ], 'Entrega una configuración inicial y una primera tarea lista para que el usuario la revise.'),
  skill('routine-healthcheck', 'Estado de las rutinas', 'automation', 'Comprueba si las rutinas configuradas siguen produciendo el resultado esperado.', [
    'Consulta la configuración y las ejecuciones recientes de las rutinas seleccionadas.',
    'Distingue falta de datos, errores de conexión, horarios incorrectos y resultados sin novedades.',
    'Relaciona cada fallo con el requisito que no pudo cumplirse y evita repetir avisos sin cambios.',
    'Propón una corrección de configuración y comprueba una ejecución cuando esté autorizada.'
  ], 'Entrega rutinas correctas, incidencias nuevas y ajustes que necesitan revisión.'),
  skill('agent-chat-healthcheck', 'Calidad de las conversaciones', 'automation', 'Revisa conversaciones de bots autorizadas para detectar problemas repetidos de funcionamiento.', [
    'Selecciona un periodo y las conversaciones que el usuario haya autorizado revisar.',
    'Busca fallos de herramientas, solicitudes sin resolver, instrucciones contradictorias y respuestas que no entregan el resultado pedido.',
    'Agrupa síntomas que compartan causa y respalda cada grupo con ejemplos del historial.',
    'Propón cambios acotados al perfil o al flujo y conserva el historial original.'
  ], 'Entrega patrones observados, evidencia y propuestas de mejora ordenadas por frecuencia e impacto.'),
  skill('working-with-teammate-agents', 'Coordinación entre bots', 'automation', 'Reparte un trabajo entre miembros existentes del equipo de Maquina cuando el encargo lo requiera.', [
    'Consulta los miembros disponibles y elige responsables según sus instrucciones y su acceso a los materiales.',
    'Envía a cada miembro un resultado esperado, contexto suficiente y límites de actuación.',
    'Evita que dos bots editen el mismo recurso simultáneamente y registra las dependencias entre encargos.',
    'Revisa los resultados recibidos y resuelve las discrepancias antes de presentarlos al usuario.'
  ], 'Entrega una respuesta integrada con el estado de cada encargo y las decisiones que siguen pendientes.'),
];
