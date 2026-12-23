defmodule ChatServiceWeb.Router do
  use Phoenix.Router

  import Plug.Conn
  import Phoenix.Controller

  pipeline :api do
    plug :accepts, ["json"]
  end

  pipeline :authenticated do
    plug ChatServiceWeb.Plugs.AuthenticateUser
  end

  # Only a participant of the conversation in the path gets past this.
  pipeline :participant do
    plug ChatServiceWeb.Plugs.RequireParticipant
  end

  scope "/api/v1", ChatServiceWeb do
    pipe_through [:api, :authenticated]

    get "/messages/conversations", ConversationController, :index
    post "/messages/conversations", ConversationController, :create
    delete "/messages/conversations/:conversation_id", ConversationController, :delete
    # Before the :chat_id routes, which would otherwise swallow "threads".
    get "/messages/threads", MessageController, :threads
    # The body names the conversation; the controller checks participation.
    post "/messages", MessageController, :create
  end

  # Every route that names a conversation in its path. Declared after the
  # scope above so "conversations" and "threads" never reach :chat_id.
  scope "/api/v1", ChatServiceWeb do
    pipe_through [:api, :authenticated, :participant]

    get "/messages/:chat_id", MessageController, :index
    get "/messages/:chat_id/threads/:thread_id", MessageController, :thread
    post "/messages/:chat_id/threads/:thread_id/read", MessageController, :thread_read
    post "/messages/:chat_id/threads/:thread_id/follow", MessageController, :thread_follow
    get "/messages/:chat_id/pinned", MessageController, :pinned
    post "/messages/:chat_id/:message_id/pin", MessageController, :pin
    delete "/messages/:chat_id/:message_id/pin", MessageController, :unpin
    post "/messages/:chat_id/read", MessageController, :mark_read
    patch "/messages/:chat_id/:message_id", MessageController, :update
    delete "/messages/:chat_id/:message_id", MessageController, :delete

    # Reactions
    get "/messages/:chat_id/:message_id/reactions", ReactionController, :index
    post "/messages/:chat_id/:message_id/reactions", ReactionController, :create
    delete "/messages/:chat_id/:message_id/reactions/:emoji", ReactionController, :delete
  end

  scope "/", ChatServiceWeb do
    get "/health", HealthController, :index
  end

  # Enable LiveDashboard in development
  if Application.compile_env(:chat_service, :dev_routes, false) do
    import Phoenix.LiveDashboard.Router

    scope "/dev" do
      pipe_through [:fetch_session, :protect_from_forgery]
      live_dashboard "/dashboard", metrics: ChatServiceWeb.Telemetry
    end
  end
end
