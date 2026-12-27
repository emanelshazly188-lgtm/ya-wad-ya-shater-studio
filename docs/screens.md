# Screen and navigation map

```mermaid
flowchart TD
  Welcome --> Role[Role selection]
  Role --> Register[Registration / Login]
  Register --> StudentHome[Student home]
  Register --> TeacherHome[Teacher dashboard]
  Register --> ParentHome[Guardian dashboard]
  Register --> Admin[AI integration settings]
  StudentHome --> Learn[Class and lesson library]
  Learn --> Notebook[Notebook and quiz]
  Learn --> Video[Video player, notes, questions]
  TeacherHome --> Class[Classroom management]
  TeacherHome --> Material[Upload, review, publish lesson]
  TeacherHome --> VideoStudio[Video studio]
  TeacherHome --> Results[Student results]
  ParentHome --> Link[Link student]
  ParentHome --> Progress[Linked student progress]
```

The app uses a persistent header and role-specific navigation. Students get home, lessons, videos, and profile. Teachers get classes, materials, videos, results, and profile. Guardians get link/progress. Administrators get AI integration settings.
