import {
  useState,
  useEffect,
  useRef,
  useCallback,
  useActionState,
  ChangeEvent,
  KeyboardEvent
} from 'react'
import Button from 'react-bootstrap/Button'
import Card from 'react-bootstrap/Card'
import CardGroup from 'react-bootstrap/CardGroup'
import Col from 'react-bootstrap/Col'
import Container from 'react-bootstrap/Container'
import Form from 'react-bootstrap/Form'
import InputGroup from 'react-bootstrap/InputGroup'
import Row from 'react-bootstrap/Row'
import { Link } from 'react-router-dom'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faLock } from '@fortawesome/free-solid-svg-icons/faLock'
import { faSpinner } from '@fortawesome/free-solid-svg-icons/faSpinner'
import { faRightToBracket } from '@fortawesome/free-solid-svg-icons/faRightToBracket'
import { faUser } from '@fortawesome/free-solid-svg-icons/faUser'
import { useLoginStatus } from '../../store'
import { loginAction as performLogin } from '../../actions'
import Dashboard from '../Dashboard/Dashboard'
import EnableSecurity from './EnableSecurity'
import { appendRedirectParam, isSafeRedirect } from './loginRedirect'

// HashRouter puts query params in the hash fragment
const getHashParams = (): URLSearchParams => {
  const hash = window.location.hash
  const queryIndex = hash.indexOf('?')
  if (queryIndex === -1) {
    return new URLSearchParams()
  }
  return new URLSearchParams(hash.substring(queryIndex + 1))
}

const getRedirectTarget = (): string | null => {
  const raw = getHashParams().get('redirect')
  return isSafeRedirect(raw) ? raw : null
}

interface LoginState {
  error: string | null
}

export default function Login() {
  const loginStatus = useLoginStatus()

  const urlParams = getHashParams()
  const initialAuthError = urlParams.has('authError')
    ? urlParams.get('message') || 'SSO login failed'
    : null

  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [rememberMe, setRememberMe] = useState(false)

  const [loginState, loginAction, isLoggingIn] = useActionState<
    LoginState,
    FormData
  >(
    async () => {
      const error = await performLogin(username, password, rememberMe)
      if (!error) {
        const target = getRedirectTarget()
        if (target) {
          window.location.href = target
        }
      }
      return { error }
    },
    { error: initialAuthError }
  )

  const prevLoginStatusRef = useRef(loginStatus.status)
  const isFirstRenderRef = useRef(true)

  const shouldSkipAutoLogin = useCallback((): boolean => {
    // Check URL params to prevent redirect loops and provide escape hatch
    const params = getHashParams()
    // A provider login that just failed would only fail again
    if (params.has('authError')) {
      return true
    }
    // Skip if user explicitly requested no auto-login (escape hatch)
    if (params.get('noAutoLogin') === 'true') {
      return true
    }
    return false
  }, [])

  useEffect(() => {
    const autoLoginProvider = loginStatus.authProviders?.find(
      (provider) => provider.autoLogin
    )
    const shouldAutoLogin =
      loginStatus.status === 'notLoggedIn' &&
      autoLoginProvider !== undefined &&
      !loginStatus.noUsers &&
      !shouldSkipAutoLogin()

    const statusChanged = prevLoginStatusRef.current !== loginStatus.status
    const shouldRedirect =
      shouldAutoLogin && (isFirstRenderRef.current || statusChanged)

    if (shouldRedirect) {
      window.location.href = appendRedirectParam(
        autoLoginProvider.loginUrl,
        getRedirectTarget()
      )
    }

    prevLoginStatusRef.current = loginStatus.status
    isFirstRenderRef.current = false
  }, [loginStatus, shouldSkipAutoLogin])

  const handleInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const { name, type, checked, value } = event.target
    const inputValue = type === 'checkbox' ? checked : value
    if (name === 'username') setUsername(inputValue as string)
    else if (name === 'password') setPassword(inputValue as string)
    else if (name === 'rememberMe') setRememberMe(inputValue as boolean)
  }

  const handleInputKeyUp = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      const form = event.currentTarget.closest('form')
      if (form) {
        form.requestSubmit()
      }
    }
  }

  if (
    loginStatus.authenticationRequired === false ||
    (loginStatus.status === 'notLoggedIn' && loginStatus.noUsers === true)
  ) {
    return <EnableSecurity />
  }

  return (
    <div>
      {loginStatus.status === 'notLoggedIn' && (
        <Container>
          <Row className="justify-content-center">
            <Col md="8">
              <CardGroup>
                <Card className="p-4">
                  <Card.Body>
                    <form action={loginAction}>
                      <h1>Login</h1>
                      <p className="text-muted">Sign In to your account</p>
                      <InputGroup className="mb-3">
                        <InputGroup.Text>
                          <FontAwesomeIcon icon={faUser} />
                        </InputGroup.Text>
                        <Form.Control
                          type="text"
                          name="username"
                          placeholder="Username"
                          onChange={handleInputChange}
                          onKeyUp={handleInputKeyUp}
                          value={username}
                        />
                      </InputGroup>
                      <InputGroup className="mb-4">
                        <InputGroup.Text>
                          <FontAwesomeIcon icon={faLock} />
                        </InputGroup.Text>
                        <Form.Control
                          type="password"
                          name="password"
                          placeholder="Password"
                          onChange={handleInputChange}
                          onKeyUp={handleInputKeyUp}
                          value={password}
                        />
                      </InputGroup>
                      <Row>
                        <Col xs="8">
                          <InputGroup className="mb-4">
                            <Form.Label className="switch switch-text switch-primary">
                              <input
                                type="checkbox"
                                name="rememberMe"
                                className="switch-input"
                                onChange={handleInputChange}
                                checked={rememberMe}
                              />
                              <span
                                className="switch-label"
                                data-on="Yes"
                                data-off="No"
                              />
                              <span className="switch-handle" />
                            </Form.Label>
                            &nbsp; Remember Me
                          </InputGroup>
                        </Col>
                      </Row>
                      <Row>
                        <Col xs="6">
                          <Button
                            type="submit"
                            variant="primary"
                            className="px-4"
                            disabled={isLoggingIn}
                          >
                            <FontAwesomeIcon
                              icon={isLoggingIn ? faSpinner : faLock}
                              spin={isLoggingIn}
                            />{' '}
                            Login
                          </Button>
                        </Col>
                        <Col xs="6" className="text-end">
                          {loginState.error && (
                            <p className="text-danger">{loginState.error}</p>
                          )}
                          {!loginState.error &&
                            loginStatus.allowNewUserRegistration && (
                              <div>
                                <Link to="/register">
                                  <Button variant="link" className="px-0">
                                    Sign up
                                  </Button>
                                </Link>
                              </div>
                            )}
                        </Col>
                      </Row>
                    </form>
                    {loginStatus.authProviders &&
                      loginStatus.authProviders.length > 0 && (
                        <>
                          <Row className="mt-4 mb-3">
                            <Col className="text-center">
                              <span className="text-muted">
                                &#8212; or &#8212;
                              </span>
                            </Col>
                          </Row>
                          {loginStatus.authProviders.map((provider) => (
                            <Row key={provider.id} className="mb-2">
                              <Col className="text-center">
                                <Button
                                  onClick={() => {
                                    window.location.href = appendRedirectParam(
                                      provider.loginUrl,
                                      getRedirectTarget()
                                    )
                                  }}
                                  variant="secondary"
                                  className="px-4"
                                >
                                  <FontAwesomeIcon icon={faRightToBracket} />{' '}
                                  {provider.name}
                                </Button>
                              </Col>
                            </Row>
                          ))}
                        </>
                      )}
                  </Card.Body>
                </Card>
              </CardGroup>
            </Col>
          </Row>
        </Container>
      )}
      {loginStatus.status === 'loggedIn' && <Dashboard />}
    </div>
  )
}
