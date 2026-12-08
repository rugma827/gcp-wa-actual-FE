import { createContext, useContext, useState } from 'react';

const AssistContext = createContext();

export function AssistProvider({ children }) {
  const [messages, setMessages] = useState([]);
  const [activityRefreshKey, setActivityRefreshKey] = useState(0);

  return (
    <AssistContext.Provider value={{
      messages, setMessages,
      activityRefreshKey, setActivityRefreshKey,
    }}>
      {children}
    </AssistContext.Provider>
  );
}

export const useAssist = () => useContext(AssistContext);
