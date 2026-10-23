# .agents

La raíz de este repositorio corresponde a `.agents`.
Las skills viven en `skills/`, sin otra carpeta `.agents` intermedia.

## Architect para T3 Code

[`skills/architect/SKILL.md`](skills/architect/SKILL.md) coordina una consulta de arquitectura.
El agente principal delega un arquitecto, que elige entre cero y cinco especialistas por ronda y modera el debate.
La skill no implementa la solución ni depende del runtime de Pitako.

### Usar la skill

Desde una conversación de T3 Code con acceso a este repositorio y al orquestador, pide:

```text
Lee /ruta/.agents/skills/architect/SKILL.md y úsalo para diseñar [objetivo].
El proyecto está en /ruta/proyecto.
Restricciones: [...].
Criterios de aceptación: [...].
No implementes todavía.
```

Sustituye las rutas por rutas absolutas accesibles para los agentes.
Conserva `skills/architect/references/specialist.md` junto a la skill.
No necesitas instalar extensiones de Pi. La disponibilidad del orquestador depende del proveedor y de la sesión de T3.

### Límites

- El arquitecto puede trabajar sin especialistas, pero debe declararlo.
- Con especialistas, usa dos rondas por defecto y hasta cinco si una cuestión decisiva lo requiere.
- En cada ronda, el arquitecto puede conservar, reactivar, sustituir o retirar participantes.
  Usa `t3_thread_send` para continuar con un agente y `delegate_task` para crear otro.
- El límite de cinco se aplica a los participantes de cada ronda y a las tareas de especialistas simultáneas.
  Los seguimientos tienen nuevos `taskId`, pero conservan la conversación del agente. El total histórico puede ser mayor.
- El diseño se devuelve al agente principal. No implica aprobación del usuario ni review independiente.
- Los límites son instrucciones para el modelo, no controles impuestos por código.
